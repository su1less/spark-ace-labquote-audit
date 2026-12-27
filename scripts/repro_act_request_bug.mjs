/**
 * Standalone minimal reproduction (3 cases: LQ-01, LQ-02, LQ-03) comparing:
 *   1. SparkACEHarness upstream `actRequest()` (trailing empty-content assistant message with `reasoning_content` + `reasoning_effort: 'none'`)
 *   2. Track 3 Fix: clean user-turn act relay (`reasoning_effort: 'none'`, `presence_penalty: 0.25`)
 * against the pinned local `llama-server.exe` + `Spark-X2.6-1.7B-Q4_K_M.gguf` on RTX 3060 `Vulkan0`.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectDir = path.resolve(scriptDir, '..')
const harnessDir = path.resolve(projectDir, '..', 'spark-ace-harness')
const modelPath = path.resolve(projectDir, '..', 'models', 'Spark-X2.6-1.7B-Q4_K_M.gguf')

const pathToUrl = p => new URL(`file:///${p.replace(/\\/g, '/')}`).href
const { LlamaRuntime } = await import(pathToUrl(path.join(harnessDir, 'packages/core/src/model/llama-runtime.js')))
const { actRequest } = await import(pathToUrl(path.join(harnessDir, 'packages/core/src/model/edge-model-gateway.js')))

const quotes = JSON.parse(await fs.readFile(path.join(projectDir, 'data/sample_quotes_20.json'), 'utf8')).slice(0, 3)
const pin = JSON.parse(await fs.readFile(path.join(harnessDir, 'resources/local-model/runtime.json'), 'utf8'))
const catalog = JSON.parse(await fs.readFile(path.join(harnessDir, 'resources/local-model/catalog.json'), 'utf8'))
const model = catalog.models[0]

const SYSTEM = 'Extract vendor quote fields into ONE flat JSON object: case_id, vendor_name, currency, unit_qty, quoted_unit, unit_price_rmb, vat_rate, shipping_rmb, quoted_total_rmb. Output JSON only.'

async function chat(started, payload) {
  const t0 = performance.now()
  const res = await fetch(`${started.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${started.token}` },
    body: JSON.stringify({ model: model.id, temperature: 0, seed: 42, max_tokens: 512, ...payload }),
  })
  const data = await res.json()
  const msg = data.choices?.[0]?.message || {}
  return {
    elapsed_ms: Math.round(performance.now() - t0),
    finish_reason: data.choices?.[0]?.finish_reason || null,
    content_len: (msg.content || '').length,
    reasoning_len: (msg.reasoning_content || '').length,
    content_preview: (msg.content || '').slice(0, 220),
    json_valid: (() => { try { JSON.parse(msg.content || ''); return true } catch { return false } })(),
  }
}

const runtime = new LlamaRuntime({
  directory: path.join(harnessDir, 'resources/local-model/runtime/win32-x64'),
  root: path.join(projectDir, '.tmp-runtime-repro'),
  pin,
})

let started = null
for (const layout of ['q8', 'default']) {
  try {
    started = await runtime.start({
      model,
      filename: modelPath,
      settings: { contextWindow: 16384, outputTokenLimit: 2048, device: 'Vulkan0', gpuLayers: 'auto', threads: 'auto', idleSeconds: 600 },
      layout,
    })
    break
  } catch (err) {
    console.warn(`Layout ${layout} failed: ${err.message}`)
  }
}
if (!started) throw new Error('Failed to start runtime')

try {
  await chat(started, { messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, reasoning_effort: 'none' })
  const results = []
  for (const q of quotes) {
    const baseReq = {
      model: model.id,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `Case ${q.case_id} (${q.vendor_name}, ${q.quote_date}): ${q.raw_message}` },
      ],
    }
    const initial = await chat(started, { ...baseReq, max_tokens: 512 })
    // 1. Upstream actRequest()
    const upstreamReq = actRequest(baseReq, 'Let me extract the fields carefully.', 'reasoning_content')
    const upstreamOut = await chat(started, upstreamReq)
    // 2. Fixed user-turn act relay
    const fixedOut = await chat(started, { ...baseReq, reasoning_effort: 'none', presence_penalty: 0.25 })
    results.push({
      case_id: q.case_id,
      initial_thinking_content_len: initial.content_len,
      upstream_act_request: upstreamOut,
      fixed_user_turn_relay: fixedOut,
    })
    console.log(`${q.case_id}: upstream(content_len=${upstreamOut.content_len}, json=${upstreamOut.json_valid}, ${upstreamOut.elapsed_ms}ms) vs fixed(content_len=${fixedOut.content_len}, json=${fixedOut.json_valid}, ${fixedOut.elapsed_ms}ms)`)
  }
  const outPath = path.join(projectDir, 'outputs/act_request_repro_3.json')
  await fs.writeFile(outPath, JSON.stringify({ model_id: model.id, layout: runtime.snapshot().layout, results }, null, 2), 'utf8')
  console.log('Saved reproduction to', outPath)
} finally {
  await runtime.stop()
  await fs.rm(path.join(projectDir, '.tmp-runtime-repro'), { recursive: true, force: true })
}
