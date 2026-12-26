import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function main() {
  const tempDir = mkdtempSync(join(tmpdir(), 'mapannai-mcp-title-'))
  process.env.SQLITE_PATH = join(tempDir, 'test.db')
  process.env.AMAP_API_KEY = 'test-amap-key'
  process.env.GOOGLE_API_KEY = 'test-google-key'

  const realFetch = globalThis.fetch
  const mockPlaces: Record<string, { name: string; location: string; address: string; id: string }> = {
    '上海 虹桥新天地购物中心': {
      name: '虹桥新天地购物中心',
      location: '121.3145,31.1942',
      address: '上海市闵行区申长路688号',
      id: 'B0FFTEST01',
    },
    '上海 国家会展中心(上海)': {
      name: '国家会展中心(上海)',
      location: '121.3008,31.1889',
      address: '上海市青浦区崧泽大道333号',
      id: 'B0FFTEST02',
    },
    '呼和浩特 呼和浩特假日酒店': {
      name: '呼和浩特假日酒店',
      location: '111.6708,40.8183',
      address: '呼和浩特市回民区中山西路',
      id: 'B0FFTEST03',
    },
    '上海 虹桥天地自定义': {
      name: '虹桥新天地购物中心',
      location: '121.3250,31.2050',
      address: '上海市闵行区申长路',
      id: 'B0FFTEST04',
    },
    '上海 空名称回退测试': {
      name: '',
      location: '121.3350,31.2150',
      address: '上海市闵行区',
      id: 'B0FFTEST05',
    },
    '上海 计划日测试点1': {
      name: '虹桥新天地购物中心',
      location: '121.3450,31.2250',
      address: '上海市闵行区申长路688号',
      id: 'B0FFTEST06',
    },
    '上海 计划日测试点2': {
      name: '国家会展中心(上海)',
      location: '121.3550,31.2350',
      address: '上海市青浦区崧泽大道333号',
      id: 'B0FFTEST07',
    },
    '上海 计划日显式标题': {
      name: '上海虹桥站',
      location: '121.3650,31.2450',
      address: '上海市闵行区申贵路1500号',
      id: 'B0FFTEST08',
    },
  }

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.hostname === 'restapi.amap.com') {
      const keywords = url.searchParams.get('keywords') || ''
      const hit = mockPlaces[keywords]
      return Response.json({
        status: '1',
        pois: hit ? [{
          id: hit.id,
          name: hit.name,
          location: hit.location,
          pname: '上海市',
          cityname: '上海市',
          adname: '闵行区',
          address: hit.address,
          type: '购物服务',
        }] : [],
      })
    }
    throw new Error(`Unexpected external fetch: ${url.href}`)
  }) as typeof fetch

  const { resolveMarkerTitle } = await import('../src/lib/places/marker-title')
  const { createMcpServer } = await import('../src/lib/mcp/server')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { getMarkerById } = await import('../src/lib/db/marker-service')
  const { upsertTrip, upsertTripDay } = await import('../src/lib/db/trip-service')
  const { getDb } = await import('../src/lib/db')

  try {
    // 1. Direct unit checks for resolveMarkerTitle
    assert.equal(
      resolveMarkerTitle({ title: '  自定义标题  ', searchResultName: '规范名', fallbackName: '上海 规范名' }),
      '自定义标题'
    )
    assert.equal(
      resolveMarkerTitle({ title: '   ', searchResultName: '虹桥新天地购物中心', fallbackName: '上海 虹桥新天地购物中心' }),
      '虹桥新天地购物中心'
    )
    assert.equal(
      resolveMarkerTitle({ searchResultName: '国家会展中心(上海)', fallbackName: '上海 国家会展中心(上海)' }),
      '国家会展中心(上海)'
    )
    assert.equal(
      resolveMarkerTitle({ searchResultName: '', fallbackName: '  备用地点名  ' }),
      '备用地点名'
    )

    // 2. Connect real MCP Client <-> McpServer over InMemoryTransport
    const server = createMcpServer()
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

    try {
      // 2a. Verify server instructions preserve trip note rule, add title rule, and guide proactive highlights
      const instructions = client.getInstructions()
      assert.ok(instructions, 'McpServer must expose instructions to MCP clients')
      assert.match(instructions, /地点笔记只有行程笔记/)
      assert.match(instructions, /城市\/地区前缀仅用于搜索消歧/)
      assert.match(instructions, /国家会展中心\(上海\)/)
      assert.match(instructions, /呼和浩特假日酒店/)
      assert.match(instructions, /重点地点与重点行程/)
      assert.match(instructions, /stops\.isHighlight/)
      assert.match(instructions, /不必每天都有重点/)

      // 2b. Verify tool schemas & descriptions
      const { tools } = await client.listTools()
      const createMarkerTool = tools.find(t => t.name === 'create_marker')
      const planTripDayTool = tools.find(t => t.name === 'plan_trip_day')
      const createDayChainTool = tools.find(t => t.name === 'create_day_chain')
      const updateDayChainTool = tools.find(t => t.name === 'update_day_chain')
      const updateMarkerTool = tools.find(t => t.name === 'update_marker')
      assert.ok(createMarkerTool && planTripDayTool && createDayChainTool && updateDayChainTool && updateMarkerTool)
      assert.match(planTripDayTool.description || '', /isHighlight/)
      assert.match(createDayChainTool.description || '', /isHighlight/)
      assert.match(updateDayChainTool.description || '', /不必每天都有/)

      for (const tool of [createMarkerTool, planTripDayTool]) {
        assert.match(tool.description || '', /仅用于搜索消歧/)
        assert.match(tool.description || '', /国家会展中心\(上海\)/)
        const placesItems = (tool.inputSchema as any)?.properties?.places?.items
        assert.ok(placesItems?.properties?.name?.description?.includes('仅用于搜索'))
        assert.ok(placesItems?.properties?.title?.description?.includes('真实地点本名'))
        assert.ok(!placesItems?.required?.includes('title'), `${tool.name} title must remain optional`)
      }
      assert.ok((updateMarkerTool.inputSchema as any)?.properties?.title?.description?.includes('真实地点本名'))

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await client.callTool({ name, arguments: args })
        assert.ok(!res.isError, `${name} returned error: ${JSON.stringify(res)}`)
        return JSON.parse((res.content as Array<{ text: string }>)[0].text)
      }

      // 3. Test create_marker
      const created = await callTool('create_marker', {
        country: 'CN',
        provider: 'amap',
        places: [
          { name: '上海 虹桥新天地购物中心', iconType: 'shopping' },
          { name: '上海 国家会展中心(上海)', iconType: 'landmark' },
          { name: '呼和浩特 呼和浩特假日酒店', iconType: 'hotel' },
          { name: '上海 虹桥天地自定义', title: '虹桥天地', iconType: 'shopping' },
          { name: '上海 空名称回退测试', iconType: 'location' },
        ],
      })

      assert.equal(created.length, 5)
      assert.equal(created[0].status, 'created')
      assert.equal(created[0].title, '虹桥新天地购物中心')
      assert.equal(getMarkerById(created[0].id)!.properties.metadata.title, '虹桥新天地购物中心')

      assert.equal(created[1].status, 'created')
      assert.equal(created[1].title, '国家会展中心(上海)')
      assert.equal(getMarkerById(created[1].id)!.properties.metadata.title, '国家会展中心(上海)')

      assert.equal(created[2].status, 'created')
      assert.equal(created[2].title, '呼和浩特假日酒店')
      assert.equal(getMarkerById(created[2].id)!.properties.metadata.title, '呼和浩特假日酒店')

      assert.equal(created[3].status, 'created')
      assert.equal(created[3].title, '虹桥天地')
      assert.equal(getMarkerById(created[3].id)!.properties.metadata.title, '虹桥天地')

      assert.equal(created[4].status, 'created')
      assert.equal(created[4].title, '上海 空名称回退测试')
      assert.equal(getMarkerById(created[4].id)!.properties.metadata.title, '上海 空名称回退测试')

      // Duplicate nearby marker keeps existing title
      const duplicate = await callTool('create_marker', {
        country: 'CN',
        provider: 'amap',
        places: [{ name: '上海 虹桥新天地购物中心', title: '不应覆盖已有标题', iconType: 'shopping' }],
      })
      assert.equal(duplicate[0].status, 'existing')
      assert.equal(duplicate[0].title, '虹桥新天地购物中心')
      assert.equal(getMarkerById(created[0].id)!.properties.metadata.title, '虹桥新天地购物中心')

      // 4. Test plan_trip_day
      const now = new Date().toISOString()
      upsertTrip({ id: 'trip-title-test', name: '上海测试', startDate: '2026-10-01', endDate: '2026-10-01', createdAt: now, updatedAt: now })
      upsertTripDay({ id: 'day-title-test', tripId: 'trip-title-test', date: '2026-10-01', markerIds: [], chains: [] })

      const planned = await callTool('plan_trip_day', {
        tripId: 'trip-title-test',
        dayId: 'day-title-test',
        country: 'CN',
        provider: 'amap',
        places: [
          { name: '上海 计划日测试点1', iconType: 'shopping' },
          { name: '上海 计划日测试点2', iconType: 'landmark' },
          { name: '上海 计划日显式标题', title: '虹桥火车站', iconType: 'transit' },
        ],
      })

      assert.equal(planned.results.length, 3)
      assert.equal(planned.results[0].title, '虹桥新天地购物中心')
      assert.equal(getMarkerById(planned.results[0].id)!.properties.metadata.title, '虹桥新天地购物中心')

      assert.equal(planned.results[1].title, '国家会展中心(上海)')
      assert.equal(getMarkerById(planned.results[1].id)!.properties.metadata.title, '国家会展中心(上海)')

      assert.equal(planned.results[2].title, '虹桥火车站')
      assert.equal(getMarkerById(planned.results[2].id)!.properties.metadata.title, '虹桥火车站')

      console.log('MCP marker title & schema tests passed!')
    } finally {
      await client.close()
      await server.close()
    }
  } finally {
    globalThis.fetch = realFetch
    getDb().close()
    rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})
