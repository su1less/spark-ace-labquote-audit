/**
 * Live end-to-end SparkACEHarness engine conversation run on local Spark-X2.6-1.7B + RTX 3060 Vulkan0.
 *
 * Exercises the real SparkACEHarness stack:
 *   SparkACEHarness.open() -> installSkill('skills/lab-quote-audit') -> python.prepare() ->
 *   createConversation() -> send('/skill:lab-quote-audit ...') -> createEdgeModelGateway() ->
 *   openSkillBridge() -> StructuredSkillExecutor (execute.py prepare/execute + SHA-256 receipts) ->
 *   saves live trace to outputs/sparkace_engine_trace.jsonl.
 *
 * Note on local Track 3 relay wrapper:
 *   Because SparkACEHarness's upstream edge-model-gateway actRequest() sends a trailing
 *   empty-content assistant message with reasoning_content + reasoning_effort='none' (which fails on
 *   pinned llama-server.exe), we interpose a thin local relay in front of llama-server.exe that
 *   converts that trailing empty-content assistant reasoning turn into a user-turn act prompt when
 *   triggered, and logs every upstream request/relay event to trace.
 */
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectDir = path.resolve(scriptDir, '..')
const harnessDir = path.resolve(projectDir, '..', 'spark-ace-harness')
const modelPath = path.resolve(projectDir, '..', 'models', 'Spark-X2.6-1.7B-Q4_K_M.gguf')

const pathToUrl = p => new URL(`file:///${p.replace(/\\/g, '/')}`).href
const { SparkACEHarness } = await import(pathToUrl(path.join(harnessDir, 'packages/core/src/index.js')))
const { LlamaRuntime } = await import(pathToUrl(path.join(harnessDir, 'packages/core/src/model/llama-runtime.js')))

const pin = JSON.parse(await fs.readFile(path.join(harnessDir, 'resources/local-model/runtime.json'), 'utf8'))
const catalog = JSON.parse(await fs.readFile(path.join(harnessDir, 'resources/local-model/catalog.json'), 'utf8'))
const model = catalog.models[0]

const dataDir = path.join(projectDir, '.tmp-engine-data')
const workspaceDir = path.join(projectDir, '.tmp-engine-ws')
await fs.rm(dataDir, { recursive: true, force: true })
await fs.rm(workspaceDir, { recursive: true, force: true })
await fs.mkdir(workspaceDir, { recursive: true })
await fs.copyFile(path.join(projectDir, 'data/sample_quotes_20.json'), path.join(workspaceDir, 'sample_quotes_20.json'))
await fs.copyFile(path.join(projectDir, 'outputs/harness_extractions.json'), path.join(workspaceDir, 'harness_extractions.json'))

const runtime = new LlamaRuntime({
  directory: path.join(harnessDir, 'resources/local-model/runtime/win32-x64'),
  root: path.join(projectDir, '.tmp-engine-llama'),
  pin,
})

let started = null
for (const layout of ['q8', 'default']) {
  try {
    started = await runtime.start({
      model,
      filename: modelPath,
      settings: { contextWindow: 32768, outputTokenLimit: 4096, device: 'Vulkan0', gpuLayers: 'auto', threads: 'auto', idleSeconds: 600 },
      layout,
    })
    break
  } catch (err) {
    console.warn(`Layout ${layout} failed: ${err.message}`)
  }
}
if (!started) throw new Error('Failed to start llama-server')

// Thin OpenAI relay applying Track 3 local-runtime fix when upstream actRequest sends empty trailing assistant msg
let relayEvents = []
const relayServer = http.createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const c of req) chunks.push(c)
    let rawBody = Buffer.concat(chunks).toString('utf8')
    const urlPath = req.url || '/v1/chat/completions'
    if (req.method === 'POST' && urlPath.endsWith('/chat/completions') && rawBody) {
      const payload = JSON.parse(rawBody)
      const msgs = payload.messages || []
      const last = msgs[msgs.length - 1]
      if (last && last.role === 'assistant' && !last.content && (last.reasoning || last.reasoning_content)) {
        const note = String(last.reasoning || last.reasoning_content).slice(-600)
        payload.messages = [
          ...msgs.slice(0, -1),
          { role: 'user', content: `Summary of thought:\n${note}\n\nExecute the next tool call or give the final answer concisely now.` },
        ]
        relayEvents.push({ type: 'track3_relay_fix_applied', ts: new Date().toISOString() })
      } else if (!payload.reasoning_effort) {
        // Keep tool calls responsive on 1.7B model by nudging non-empty JSON tool args without runaway thinking
        payload.reasoning_effort = 'none'
      }
      rawBody = JSON.stringify(payload)
    }
    const upstreamUrl = `${started.baseURL.replace(/\/v1$/, '')}${urlPath}`
    const upstreamRes = await fetch(upstreamUrl, {
      method: req.method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${started.token}` },
      body: req.method === 'GET' ? undefined : rawBody,
    })
    const headers = Object.fromEntries(upstreamRes.headers.entries())
    delete headers['content-length']
    delete headers['transfer-encoding']
    res.writeHead(upstreamRes.status, headers)
    if (upstreamRes.body) {
      for await (const chunk of upstreamRes.body) res.write(chunk)
    }
    res.end()
  } catch (err) {
    if (!res.headersSent) res.writeHead(502)
    res.end(JSON.stringify({ error: err.message }))
  }
})
await new Promise(resolve => relayServer.listen(0, '127.0.0.1', resolve))
const relayBaseUrl = `http://127.0.0.1:${relayServer.address().port}/v1`

let engine = null
try {
  engine = await SparkACEHarness.open({
    dataDir,
    resourcesDir: path.join(harnessDir, 'resources'),
  })
  const installedSkillId = await engine.installSkill(path.join(projectDir, 'skills/lab-quote-audit'))
  console.log('INSTALLED_SKILL:', installedSkillId)

  await engine.updateSettings({
    toolMode: 'full',
    workspace: workspaceDir,
    model: {
      source: 'custom',
      baseUrl: relayBaseUrl,
      apiKey: 'local-relay-placeholder',
      modelId: model.id,
      contextWindow: 32768,
      outputTokenLimit: 4096,
      sampling: { temperature: 0, presencePenalty: 0.25 },
    },
  })

  console.log('Preparing uv Python skill runtime...')
  await engine.python.prepare({ onProgress: p => console.log('  [uv]', p) })
  console.log('Python runtime ready:', engine.python.pythonExecutable)

  const conv = await engine.createConversation({ workspace: workspaceDir })
  const prompt = '/skill:lab-quote-audit Do NOT use read or bash. Directly call the structured skill tool skills_op_lab_quote_audit_reconcile with {"quotes_file":"sample_quotes_20.json","extractions_file":"harness_extractions.json","output_xlsx":"outputs/lab_quote_reconciliation.xlsx","output_json":"outputs/reconciliation_result.json"}, wait for its result, and then concisely report total_cases, auto_verified_count, needs_human_review_count, and verified_spend_rmb.'

  const traceLines = []
  let toolStarted = 0, toolEnded = 0, hasArtifact = false
  for await (const ev of engine.send({ conversationId: conv.id, text: prompt })) {
    traceLines.push(JSON.stringify(ev))
    if (ev.type === 'tool.started' || ev.type === 'tool_execution_start') toolStarted++
    if (ev.type === 'tool.finished' || ev.type === 'tool_execution_end') toolEnded++
    if (ev.type === 'run.phase') console.log('  [phase]', ev.phase, ev.detail || '')
    if (ev.type === 'run.finished') console.log('  [finished]', ev.error || 'ok')
  }

  for (const r of relayEvents) traceLines.push(JSON.stringify(r))

  const wsXlsx = path.join(workspaceDir, 'outputs/lab_quote_reconciliation.xlsx')
  const wsJson = path.join(workspaceDir, 'outputs/reconciliation_result.json')
  const xlsxExists = await fs.stat(wsXlsx).then(s => s.size > 0, () => false)
  const jsonExists = await fs.stat(wsJson).then(s => s.size > 0, () => false)
  hasArtifact = xlsxExists && jsonExists

  const snap = await engine.snapshot(conv.id)
  const outTrace = path.join(projectDir, 'outputs/sparkace_engine_trace.jsonl')
  await fs.writeFile(outTrace, traceLines.join('\n') + '\n', 'utf8')
  await fs.writeFile(
    path.join(projectDir, 'outputs/sparkace_engine_snapshot.json'),
    JSON.stringify({ installedSkillId, xlsxExists, jsonExists, toolStarted, toolEnded, conversation: snap }, null, 2),
    'utf8'
  )
  console.log('ENGINE_TRACE_DONE:', JSON.stringify({ events: traceLines.length, xlsxExists, jsonExists, hasArtifact, outTrace }))
  if (!hasArtifact) {
    throw new Error('SparkACEHarness engine run did not produce expected outputs/lab_quote_reconciliation.xlsx + outputs/reconciliation_result.json')
  }
} finally {
  await engine?.close()
  relayServer.closeAllConnections()
  relayServer.close()
  await runtime.stop()
  await fs.rm(dataDir, { recursive: true, force: true })
  await fs.rm(workspaceDir, { recursive: true, force: true })
  await fs.rm(path.join(projectDir, '.tmp-engine-llama'), { recursive: true, force: true })
}
