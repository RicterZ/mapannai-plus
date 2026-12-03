import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { postTravelQuery, registerTravelTools, runFlyai } from '../src/lib/mcp/tools/travel-tools'

async function toolNames() {
  const server = new McpServer({ name: 't', version: '1' })
  server.registerTool('baseline', { description: 'b' }, () => ({ content: [] }))
  registerTravelTools(server)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'c', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  const names = (await client.listTools()).tools.map(t => t.name).sort()
  await client.close()
  return names
}

async function main() {
  for (const key of ['CTRIP_WENDAO_TOKEN', 'MEITUAN_HT_TOKEN', 'FLYAI_API_KEY']) delete process.env[key]
  assert.deepEqual(await toolNames(), ['baseline'])
  process.env.CTRIP_WENDAO_TOKEN = 'ct'; process.env.MEITUAN_HT_TOKEN = 'mt'; process.env.FLYAI_API_KEY = 'fk'
  assert.deepEqual(await toolNames(), ['baseline', 'ctrip_travel_query', 'fliggy_ai_search', 'fliggy_search_flights', 'fliggy_search_hotels', 'fliggy_search_poi', 'fliggy_search_trains', 'meituan_travel_query'])

  const seen: any[] = []
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
      if (req.url === '/fail') { res.statusCode = 401; res.end('{"msg":"token secret-token invalid"}'); return }
      if (req.url === '/slow') return
      res.end(req.url === '/big' ? JSON.stringify({ code: 0, data: 'x'.repeat(20_000) }) : JSON.stringify({ code: 0, data: '秋叶原拉面' }))
    })
  }).listen(0)
  const base = `http://127.0.0.1:${(http.address() as any).port}`
  const signal = new AbortController().signal
  const ok = await postTravelQuery('Meituan', `${base}/ok`, { headers: { Authorization: 'mt' }, body: { query: 'q' } }, j => j.data, signal, 5000)
  assert.equal(ok.isError, false)
  assert.match(ok.content[0].text, /Untrusted Meituan[\s\S]*秋叶原拉面/)
  assert.equal(seen[0].auth, 'mt')
  const failed = await postTravelQuery('Ctrip', `${base}/fail`, { headers: {}, body: {} }, j => j.data, signal, 5000)
  assert.equal(failed.isError, true)
  assert.doesNotMatch(failed.content[0].text, /secret-token/)
  const big = await postTravelQuery('Ctrip', `${base}/big`, { headers: {}, body: {} }, j => j.data, signal, 5000)
  assert.match(big.content[0].text, /\[Content truncated\]$/)
  const cancel = new AbortController()
  setTimeout(() => cancel.abort(), 100)
  assert.equal((await postTravelQuery('Ctrip', `${base}/slow`, { headers: {}, body: {} }, j => j.data, cancel.signal, 5000)).isError, true)
  http.close(); http.closeAllConnections()

  const dir = mkdtempSync(join(tmpdir(), 'flyai-'))
  const cli = join(dir, 'flyai')
  writeFileSync(cli, `#!/bin/sh\nif [ "$1" = bad ]; then echo '{"status":1,"message":"key fk"}'; exit 1; fi\nprintf '{"status":0,"data":"%s|%s|%s"}' "$1" "$3" "$FLYAI_API_KEY"\n`)
  chmodSync(cli, 0o755)
  const fly = await runFlyai(['ai-search', '--query', "it's 秋叶原; rm -rf /"], signal, cli)
  assert.match(fly.content[0].text, /ai-search\|it's 秋叶原; rm -rf \/\|fk/)
  const bad = await runFlyai(['bad'], signal, cli)
  assert.equal(bad.isError, true)
  assert.doesNotMatch(bad.content[0].text, /fk/)
  console.log('travel tools ok')
}

main().catch(error => { console.error(error); process.exit(1) })
