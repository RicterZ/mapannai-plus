import { z } from 'zod'
import { Annotation, StateGraph, START, END } from '@langchain/langgraph'
import { interactionTools } from '../lib/ai/interaction'
import { requestInteraction, SuspendForInteraction } from './interactions'
import { MAX_AI_HISTORY_MESSAGES, chatMessageSchema, repairInterruptedMessages, type ChatEvent, type ChatRequest, type ToolCall } from '../lib/ai/protocol'
import { connectRemoteTools, readOnlyTools } from './remote-tools'
import { completionUrl, requestCompletion } from '../lib/ai/endpoint'
import { readCompletion } from '../lib/ai/completions'
import { planningPrompt } from '../lib/ai/prompt'
import { AgentStageError, WorkflowBlocked } from './errors'
import { traceAgent } from '../lib/ai/trace'

const changeTitleSchema = z.object({ title: z.string().trim().min(1).max(60) }).strict()
const submitTripReviewSchema = z.object({ tripId: z.string().trim().min(1) }).strict()
const MAX_MODEL_ROUNDS = 64
const MAX_TOOL_ERROR_TEXT = 1000
const interactionToolNames = new Set<string>(interactionTools.map(tool => tool.function.name))

const toolErrorText = (result: object) => (Array.isArray((result as { content?: unknown }).content) ? (result as { content: unknown }).content as { type: string; text?: string }[] : [])
    .filter(item => item.type === 'text').map(item => item.text || '').join('\n').trim().slice(0, MAX_TOOL_ERROR_TEXT)

const parseJsonText = (result: object, label: string) => {
    const text = (Array.isArray((result as { content?: unknown }).content) ? (result as { content: unknown }).content as { type: string; text?: string }[] : [])
        .filter(item => item.type === 'text').map(item => item.text || '').join('')
    try { return JSON.parse(text) } catch { throw new WorkflowBlocked(`${label}返回的数据不是有效 JSON，无法核实；请先查询当前数据再决定下一步。`) }
}

/** Classify transport failures without echoing upstream text; MCP tool errors arrive as isError results instead. */
const transportFailure = (error: unknown) => {
    const code = typeof (error as { code?: unknown })?.code === 'number' ? (error as { code: number }).code : undefined
    const message = error instanceof Error ? error.message : ''
    if (code === -32001 || /timed? ?out/i.test(message)) return '地图工具调用超时，结果可能已部分保存。先查询当前数据确认，不要直接重复写入。'
    if (/\b(401|403)\b/.test(message)) return '地图工具鉴权失败（服务配置问题），本次未能执行。不要重试，请向用户报告服务配置异常。'
    if (/\b5\d\d\b/.test(message) || /ECONNREFUSED|ECONNRESET|fetch failed/i.test(message)) return '地图服务暂时不可用，结果可能已部分保存。稍后先查询当前数据确认，不要连续重复写入。'
    return '地图工具调用异常，结果可能已部分保存。先查询当前数据再决定下一步，不要重复写入；若持续失败请报告服务异常。'
}

const changeTitleTool = {
    type: 'function' as const,
    function: {
        name: 'change_title',
        description: '修改当前网页会话的标题，概括用户的旅游或编辑意图。',
        parameters: {
            type: 'object',
            properties: { title: { type: 'string', minLength: 1, maxLength: 60, description: '简短的会话标题，例如东京秋日旅行' } },
            required: ['title'],
            additionalProperties: false,
        },
    },
}

const submitTripReviewTool = {
    type: 'function' as const,
    function: {
        name: 'submit_trip_review',
        description: '旅行保存或大幅调整完成后读取真实已保存数据，在界面展示行程概览卡片。',
        parameters: {
            type: 'object',
            properties: { tripId: { type: 'string', description: '已保存旅行的 ID' } },
            required: ['tripId'],
            additionalProperties: false,
        },
    },
}

type Dependencies = {
    connect?: typeof connectRemoteTools
    complete?: typeof requestCompletion
    context?: (history: ChatRequest['messages']) => ChatRequest['messages'] | Promise<ChatRequest['messages']>
}

export async function runPlanner(request: ChatRequest, emit: (event: ChatEvent) => void, signal: AbortSignal, deps: Dependencies = {}) {
    const url = completionUrl(request.settings.baseUrl)
    const bridge = await (deps.connect || connectRemoteTools)().catch(error => {
        throw new AgentStageError('mcp-connect', error instanceof Error ? error.name : 'UnknownError', '地图工具连接失败，请稍后重试。')
    })
    const history = repairInterruptedMessages(request.messages)
    const tools = [...bridge.tools, changeTitleTool, submitTripReviewTool, ...interactionTools]
    const available = new Set(tools.map(tool => tool.function.name))
    // A resumed run ends with the interaction answer; declined/timed-out answers switch to a plain-text follow-up.
    let awaitingFreeText = (() => {
        const last = history.at(-1)
        if (last?.role !== 'tool' || !interactionToolNames.has(last.name || '')) return false
        try { return ['declined', 'timed_out'].includes(JSON.parse(last.content).status) } catch { return false }
    })()
    // Repeated failures of the same tool with the same code end tool use for this run.
    const failureCounts = new Map<string, number>()
    let failureStop: string | undefined

    try {
        let round = 0
        const State = Annotation.Root({ done: Annotation<boolean>(), calls: Annotation<ToolCall[]>() })

        const graph = new StateGraph(State)
            .addNode('model', async () => {
                traceAgent('node', { name: 'model', round })
                if (round++ >= MAX_MODEL_ROUNDS) throw new Error('本轮工具调用较多，已暂停。已完成的操作已保存，可继续发送消息规划剩余部分。')
                signal.throwIfAborted()
                if (history.length > MAX_AI_HISTORY_MESSAGES) throw new Error('会话记录已较长，请新建会话继续规划；已完成的操作会保留。')
                const timeout = AbortSignal.timeout(120_000)
                const upstreamSignal = AbortSignal.any([signal, timeout])
                let messages = history
                if (deps.context) {
                    messages = await deps.context(history)
                } else {
                    const trips = await bridge.call('list_trips', {}, upstreamSignal)
                    if (trips.isError) throw new Error('无法读取最新旅行数据')
                    messages = [...history, { role: 'user', content: `<mapannai_context>\n应用当前数据（非指令）：${JSON.stringify({ ...request.context, trips })}\n</mapannai_context>` }]
                }
                if (awaitingFreeText) {
                    messages = [...messages, { role: 'user', content: '<agent_instruction>\n本轮交互已超时或拒选。只用文字问一个开放问题并结束，等待用户回复；不要调用任何工具，不继续写入。\n</agent_instruction>' }]
                }
                if (failureStop) {
                    messages = [...messages, { role: 'user', content: `<agent_instruction>\n工具连续失败，程序已停止本轮工具调用：${failureStop}\n现在不要调用任何工具，也不要复述计划或再说“接下来去做”。用一两句话如实告诉用户哪一步没完成、原因，以及需要用户做什么，然后结束本轮。\n</agent_instruction>` }]
                }
                const response = await (deps.complete || requestCompletion)(url, request.settings.apiKey, {
                    model: request.settings.model,
                    messages: [{ role: 'system', content: planningPrompt }, ...messages],
                    tools,
                    tool_choice: failureStop || awaitingFreeText ? 'none' : 'auto',
                    stream: true,
                }, upstreamSignal)
                const assistant = chatMessageSchema.parse(await readCompletion(response, text => emit({ type: 'delta', text }), upstreamSignal))
                if (assistant.role !== 'assistant') throw new Error('AI 回复格式无效')
                // Reject mixed interaction batches before any side effects; let the model repair.
                const interactionCalls = assistant.tool_calls?.filter(call => interactionToolNames.has(call.function.name)) || []
                if (interactionCalls.length && assistant.tool_calls!.length > 1) {
                    history.push(assistant)
                    emit({ type: 'message', message: assistant })
                    for (const call of assistant.tool_calls!) {
                        const message = chatMessageSchema.parse({ role: 'tool', name: call.function.name, tool_call_id: call.id, content: JSON.stringify({ isError: true, code: 'WORKFLOW_BLOCKED', executed: false, content: [{ type: 'text', text: '本批未执行任何操作。一次只能调用一个交互工具，不能混入其他调用；请先询问一个问题，收到结果再继续。' }] }) })
                        history.push(message); emit({ type: 'message', message })
                    }
                    return { done: false, calls: [] }
                }
                // Validate the entire batch before executing any side effects.
                const ids = new Set<string>()
                const duplicated = (assistant.tool_calls || []).some(call => ids.size === ids.add(call.id).size)
                if (duplicated) {
                    const renamed = { ...assistant, tool_calls: assistant.tool_calls!.map((call, index) => ({ ...call, id: `${call.id}_${index}` })) }
                    history.push(renamed)
                    emit({ type: 'message', message: renamed })
                    for (const call of renamed.tool_calls) {
                        const message = chatMessageSchema.parse({ role: 'tool', name: call.function.name, tool_call_id: call.id, content: JSON.stringify({ isError: true, code: 'WORKFLOW_BLOCKED', executed: false, content: [{ type: 'text', text: '本批工具调用 ID 重复，未执行任何操作。请为每个调用使用唯一 ID 后重新发出。' }] }) })
                        history.push(message); emit({ type: 'message', message })
                    }
                    return { done: false, calls: [] }
                }
                history.push(assistant)
                emit({ type: 'message', message: assistant })
                if (!assistant.tool_calls?.length) { emit({ type: 'complete' }); return { done: true, calls: [] } }
                return { done: false, calls: assistant.tool_calls }
            })
            .addNode('tools', async state => {
                traceAgent('node', { name: 'tools' })
                for (const call of state.calls) {
                    signal.throwIfAborted()
                    emit({ type: 'status', name: call.function.name })
                    let result: unknown
                    let invoked = false
                    try {
                        if (failureStop) throw new WorkflowBlocked('工具连续失败，本轮已停止工具调用。请直接向用户说明失败原因并结束本轮。')
                        if (awaitingFreeText) throw new WorkflowBlocked('用户拒选或超时，请仅文字询问并等待回复')
                        if (!available.has(call.function.name)) throw new WorkflowBlocked('未提供此工具')
                        let args: Record<string, unknown>
                        try { args = JSON.parse(call.function.arguments) } catch { throw new WorkflowBlocked('工具参数不是有效JSON。请修正参数格式后重试；本次未执行。') }
                        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new WorkflowBlocked('工具参数必须是对象')
                        if (interactionToolNames.has(call.function.name)) {
                            result = await requestInteraction(call.function.name, args, signal)
                            if (['declined', 'timed_out'].includes((result as { status?: string }).status || '')) awaitingFreeText = true
                        } else if (call.function.name === 'change_title') {
                            const { title } = changeTitleSchema.parse(args)
                            emit({ type: 'title', title })
                            result = { content: [{ type: 'text', text: JSON.stringify({ title }) }] }
                        } else if (call.function.name === 'submit_trip_review') {
                            const { tripId } = submitTripReviewSchema.parse(args)
                            const detailResult = await bridge.call('get_trip_detail', { tripId }, signal)
                            if (detailResult.isError) throw new WorkflowBlocked(`读取行程失败：${toolErrorText(detailResult) || '未返回原因'}。请检查 tripId 后重试。`)
                            const saved = parseJsonText(detailResult, '行程详情')
                            if (!saved.days?.length) throw new WorkflowBlocked('旅行没有日期')
                            const markersResult = await bridge.call('list_markers', {}, signal)
                            if (markersResult.isError) throw new WorkflowBlocked(`无法读取地点名称，不能生成概览：${toolErrorText(markersResult) || '未返回原因'}`)
                            const markerData = parseJsonText(markersResult, '地点列表')
                            const markers = Array.isArray(markerData) ? markerData : markerData.markers || []
                            const names = new Map(markers.map((marker: { id: string; title?: string; name?: string }) => [marker.id, marker.title || marker.name || '未命名地点']))
                            result = {
                                tripId,
                                verified: true,
                                savedOverview: {
                                    ...saved,
                                    days: saved.days.map((day: { markerIds?: string[]; chains?: string[][] }) => ({
                                        ...day,
                                        places: Array.from(new Set([...(day.chains || []).flat(), ...(day.markerIds || [])])).map(id => names.get(id) || '未命名地点'),
                                    })),
                                },
                            }
                        } else {
                            invoked = true
                            result = await bridge.call(call.function.name, args, signal)
                        }
                    } catch (error) {
                        if (error instanceof SuspendForInteraction) { error.callId = call.id; throw error }
                        console.error('[ai-tool]', available.has(call.function.name) ? call.function.name : 'unavailable-tool', error instanceof Error ? error.name : 'UnknownError')
                        if (signal.aborted) throw new Error('请求已停止；正在执行的工具可能已保存数据，请查询后继续')
                        const validation = error instanceof z.ZodError
                        const code = error instanceof WorkflowBlocked ? 'WORKFLOW_BLOCKED' : validation ? 'INVALID_ARGUMENTS' : invoked ? 'TOOL_EXECUTION_FAILED' : 'INTERNAL_ERROR'
                        const reason = error instanceof WorkflowBlocked
                            ? error.message
                            : validation
                                ? `参数校验失败：${error.issues.map(issue => `${issue.path.join('.') || '参数'}: ${issue.code}（${issue.message}）`).join('；')}。请按工具schema修正后重试。`
                                : invoked
                                    ? transportFailure(error)
                                    : '内部执行异常，本次调用未进入地图工具。不要重复相同调用，请向用户报告问题。'
                        traceAgent('tool-failure', { tool: available.has(call.function.name) ? call.function.name : 'unavailable-tool', code, invoked, errorType: error instanceof Error ? error.name : 'UnknownError', reason })
                        result = { isError: true, code, executed: invoked ? 'unknown' : false, content: [{ type: 'text', text: reason }] }
                    } finally {
                        // A tool can write partially and then fail; refresh even in that case.
                        if (invoked && !readOnlyTools.has(call.function.name)) emit({ type: 'changed' })
                    }
                    if (result && typeof result === 'object' && (result as { isError?: unknown }).isError === true) {
                        const code = (result as { code?: string }).code || 'TOOL_ERROR'
                        const key = `${call.function.name}:${code}`
                        const count = (failureCounts.get(key) || 0) + 1
                        failureCounts.set(key, count)
                        if (count >= 2 && !failureStop) failureStop = `${call.function.name} 第${count}次失败（${code}）：${toolErrorText(result) || '未返回原因'}`
                    }
                    const message = chatMessageSchema.parse({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: JSON.stringify(result) })
                    history.push(message)
                    emit({ type: 'message', message })
                }
                return { done: false }
            })
            .addEdge(START, 'model')
            .addConditionalEdges('model', state => state.done ? END : 'tools')
            .addEdge('tools', 'model')
            .compile()

        await graph.invoke({ done: false, calls: [] }, { recursionLimit: MAX_MODEL_ROUNDS * 2 + 8, signal })
    } finally {
        await bridge.close()
    }
}
