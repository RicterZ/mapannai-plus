import assert from 'node:assert/strict'
import { runPlanner } from '../src/agent/planner'
import type { ChatEvent, ChatMessage } from '../src/lib/ai/protocol'

const settings = { baseUrl: 'https://example.com/v1', apiKey: 'test-key', model: 'mock' }
const context = { localDate: '2026-12-17', tripId: 'trip-1', dayId: null }

const reply = (content: string | null, tool_calls?: Array<{ id: string; name: string; args: unknown }>) =>
    Response.json({
        choices: [{
            message: {
                role: 'assistant',
                content,
                ...(tool_calls ? { tool_calls: tool_calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}),
            },
        }],
    })

async function testChoiceImmediatelyAllowsWrite() {
    const events: ChatEvent[] = []
    const updated: Array<{ id: string; title: string }> = []
    let rounds = 0
    const messages: ChatMessage[] = [
        { role: 'user', content: '上海看房通勤的标记 prefix 都有上海，帮我看看' },
        { role: 'assistant', content: '我先问你：', tool_calls: [{ id: 'ask_1', type: 'function', function: { name: 'ask_choice', arguments: JSON.stringify({ question: '这7个地点名字，你想怎么改？', options: [{ id: 'strip', label: '只删「上海」前缀，其余原样' }, { id: 'short', label: '顺手精简成短名' }] }) } }] },
        { role: 'tool', name: 'ask_choice', tool_call_id: 'ask_1', content: JSON.stringify({ status: 'selected', selection: ['strip'], source: 'user', kind: 'ask_choice', summary: '只删「上海」前缀，其余原样' }) },
    ]
    await runPlanner({ settings, context, messages }, e => events.push(e), new AbortController().signal, {
        context: h => h,
        connect: async () => ({
            tools: [{ type: 'function', function: { name: 'update_marker', description: 'update marker', parameters: { type: 'object' } } }],
            call: async (name, args) => {
                assert.equal(name, 'update_marker')
                updated.push(args as { id: string; title: string })
                return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
            },
            close: async () => {},
        }),
        complete: async (_url, _key, body) => {
            assert.equal((body as { tool_choice: string }).tool_choice, 'auto')
            if (rounds++ === 0) return reply(null, [{ id: 'upd_1', name: 'update_marker', args: { id: 'm1', title: '小木桥路219号-4' } }])
            return reply('7个地点前缀都删好啦。')
        },
    })
    assert.equal(rounds, 2, 'single model -> tools -> model loop with zero extra assess/stage LLM calls')
    assert.deepEqual(updated, [{ id: 'm1', title: '小木桥路219号-4' }])
    assert.equal(events.some(e => e.type === 'changed'), true)
    assert.equal(events.at(-1)?.type, 'complete')
}

async function testDeclinedChoiceEnforcesFreeText() {
    let toolChoiceSeen = ''
    let writes = 0
    const messages: ChatMessage[] = [
        { role: 'user', content: '改一下名字' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'ask_1', type: 'function', function: { name: 'ask_choice', arguments: '{}' } }] },
        { role: 'tool', name: 'ask_choice', tool_call_id: 'ask_1', content: JSON.stringify({ status: 'declined', selection: null, source: 'user', kind: 'ask_choice' }) },
    ]
    await runPlanner({ settings, context, messages }, () => {}, new AbortController().signal, {
        context: h => h,
        connect: async () => ({
            tools: [{ type: 'function', function: { name: 'update_marker', description: 'update marker', parameters: { type: 'object' } } }],
            call: async () => { writes++; return { content: [] } },
            close: async () => {},
        }),
        complete: async (_url, _key, body) => {
            toolChoiceSeen = (body as { tool_choice: string }).tool_choice
            return reply('那你希望改成什么格式呢？直接告诉我。')
        },
    })
    assert.equal(toolChoiceSeen, 'none')
    assert.equal(writes, 0)
}

async function testSubmitTripReviewAllowsRestDay() {
    const events: ChatEvent[] = []
    let rounds = 0
    await runPlanner({ settings, context, messages: [{ role: 'user', content: '展示一下已保存的行程' }] }, e => events.push(e), new AbortController().signal, {
        context: h => h,
        connect: async () => ({
            tools: [
                { type: 'function', function: { name: 'get_trip_detail', description: 'detail', parameters: { type: 'object' } } },
                { type: 'function', function: { name: 'list_markers', description: 'markers', parameters: { type: 'object' } } },
            ],
            call: async name => {
                if (name === 'get_trip_detail') {
                    return {
                        content: [{
                            type: 'text',
                            text: JSON.stringify({
                                id: 'trip-1',
                                name: '京都慢游',
                                days: [
                                    { id: 'd1', date: '2026-11-01', title: '古寺漫步', markerIds: ['m1'], chains: [['m1']] },
                                    { id: 'd2', date: '2026-11-02', title: '', markerIds: [], chains: [] },
                                ],
                            }),
                        }],
                    }
                }
                return { content: [{ type: 'text', text: JSON.stringify([{ id: 'm1', title: '清水寺' }]) }] }
            },
            close: async () => {},
        }),
        complete: async () => rounds++ === 0 ? reply(null, [{ id: 'rev_1', name: 'submit_trip_review', args: { tripId: 'trip-1' } }]) : reply('行程已整理好。'),
    })
    const toolMessage = events.find(e => e.type === 'message' && e.message.role === 'tool' && e.message.name === 'submit_trip_review')
    assert(toolMessage && toolMessage.type === 'message')
    const parsed = JSON.parse(toolMessage.message.content || '{}')
    assert.equal(parsed.verified, true)
    assert.deepEqual(parsed.savedOverview.days[0].places, ['清水寺'])
    assert.deepEqual(parsed.savedOverview.days[1].places, [])
}

async function testDuplicateCallIdsAndFailureCircuitBreaker() {
    let calls = 0
    let round = 0
    const toolChoices: string[] = []
    await runPlanner({ settings, context, messages: [{ role: 'user', content: '测试容错' }] }, () => {}, new AbortController().signal, {
        context: h => h,
        connect: async () => ({
            tools: [{ type: 'function', function: { name: 'update_marker', description: 'update', parameters: { type: 'object' } } }],
            call: async () => { calls++; return { isError: true, content: [{ type: 'text', text: 'boom' }] } },
            close: async () => {},
        }),
        complete: async (_url, _key, body) => {
            toolChoices.push((body as { tool_choice: string }).tool_choice)
            round++
            if (round === 1) return reply(null, [{ id: 'dup', name: 'update_marker', args: {} }, { id: 'dup', name: 'update_marker', args: {} }])
            if (round === 2) return reply(null, [{ id: 'ok1', name: 'update_marker', args: {} }])
            if (round === 3) return reply(null, [{ id: 'ok2', name: 'update_marker', args: {} }])
            return reply('更新失败两次，我先停下来告诉你原因。')
        },
    })
    assert.equal(calls, 2, 'duplicate batch must not execute; circuit breaker stops after 2nd failure')
    assert.deepEqual(toolChoices, ['auto', 'auto', 'auto', 'none'])
}

async function main() {
    await testChoiceImmediatelyAllowsWrite()
    await testDeclinedChoiceEnforcesFreeText()
    await testSubmitTripReviewAllowsRestDay()
    await testDuplicateCallIdsAndFailureCircuitBreaker()
    console.log('Agent flow checks passed: choice->write works immediately, declined enforces text, submit_trip_review handles rest days, duplicate IDs & circuit breaker intact')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
