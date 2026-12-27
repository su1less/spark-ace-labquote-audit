/**
 * Comparable Same-Baseline Evaluation (N=20) on Local Spark-X2.6-1.7B + SparkACEHarness.
 *
 * Fixed across all conditions:
 *   - Model: XHToken/Spark-X2.6-1.7B-GGUF (Q4_K_M, rev d975b0a516dc8246432468178e28bc32d1ba52dc)
 *   - Runtime: SparkACEHarness pinned win32-x64 llama-server.exe on Vulkan0 (RTX 3060 12GB)
 *   - Context: 16384, Temperature: 0, Seed: 42, Same 20 inputs (data/sample_quotes_20.json)
 *
 * Conditions:
 *   1. baseline_thinking: Raw local Spark-X2.6-1.7B (max_tokens=1024, default thinking on, strict JSON.parse, no Harness).
 *   2. baseline_nothink:  Raw local Spark-X2.6-1.7B with thinking disabled (reasoning_effort='none', strict JSON.parse, model self-math & self-verdict, no Harness).
 *   3. sparkace_harness:  Same model + Track 3 + Track 2 Harness recovery pipeline:
 *        (a) Local-runtime-safe budget-forcing act relay (clean user-turn relay + reasoning_effort='none' + presence_penalty)
 *        (b) Unbiased vendor-only extraction + small-model JSON sanitizer + parseLenientJson + prepareArguments + 1 bounded teaching retry + repetition guard
 *        (c) Deterministic structured skill (skills/lab-quote-audit/scripts/quote_audit.py)
 *        (d) On-disk Excel verification gate (deliverableProblem, spreadsheetArithmeticProblem, ungroundedDateProblem from delivery-check.js)
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectDir = path.resolve(scriptDir, '..')
const harnessDir = path.resolve(projectDir, '..', 'spark-ace-harness')
const modelPath = path.resolve(projectDir, '..', 'models', 'Spark-X2.6-1.7B-Q4_K_M.gguf')

const { LlamaRuntime } = await import(pathToUrl(path.join(harnessDir, 'packages/core/src/model/llama-runtime.js')))
const { parseLenientJson, prepareArguments } = await import(pathToUrl(path.join(harnessDir, 'packages/core/src/policy/argument-repair.js')))
const { runawayVerdict } = await import(pathToUrl(path.join(harnessDir, 'packages/core/src/policy/repetition.js')))
const { deliverableProblem, spreadsheetArithmeticProblem, ungroundedDateProblem, extractDates } = await import(pathToUrl(path.join(harnessDir, 'packages/core/src/policy/delivery-check.js')))

function pathToUrl(p) {
  return new URL(`file:///${p.replace(/\\/g, '/')}`).href
}

const EXTRACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['case_id', 'currency', 'unit_qty', 'quoted_unit', 'unit_price_rmb', 'vat_rate', 'shipping_rmb', 'quoted_total_rmb', 'status'],
  properties: {
    case_id: { type: 'string', description: 'Case ID e.g. LQ-01' },
    vendor_name: { type: 'string', description: 'Vendor name' },
    currency: { type: 'string', description: 'RMB or USD' },
    unit_qty: { type: ['number', 'null'], description: 'Numeric quantity quoted' },
    quoted_unit: { type: 'string', description: 'Measure unit word only' },
    unit_price_rmb: { type: ['number', 'null'], description: 'Numeric unit price in RMB (null if missing or non-RMB)' },
    vat_rate: { type: ['number', 'null'], description: 'Decimal VAT rate e.g. 0.13 or 0.06 (null if negotiable or missing)' },
    shipping_rmb: { type: ['number', 'null'], description: 'Numeric shipping fee in RMB (0 if free, null if unknown)' },
    quoted_subtotal_rmb: { type: ['number', 'null'], description: 'Vendor stated subtotal before tax' },
    quoted_vat_rmb: { type: ['number', 'null'], description: 'Vendor stated VAT amount' },
    quoted_total_rmb: { type: ['number', 'null'], description: 'Vendor stated grand total in RMB' },
    lead_time_note: { type: 'string', description: 'Delivery lead time phrase' },
    calc_total_rmb: { type: ['number', 'null'], description: 'Calculated total RMB' },
    status: { type: 'string', enum: ['AUTO_VERIFIED', 'NEEDS_HUMAN_REVIEW'], description: 'Review verdict' },
    issues: { type: 'array', items: { type: 'string' }, description: 'Detected issue codes or notes' },
  },
}

const HARNESS_EXTRACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['case_id', 'vendor_name', 'currency', 'unit_qty', 'quoted_unit', 'unit_price_rmb', 'vat_rate', 'shipping_rmb', 'quoted_subtotal_rmb', 'quoted_vat_rmb', 'quoted_total_rmb', 'lead_time_note'],
  properties: {
    case_id: { type: 'string', description: 'Case ID such as LQ-01' },
    vendor_name: { type: 'string', description: 'Vendor name' },
    currency: { type: 'string', description: 'RMB or USD' },
    unit_qty: { type: ['number', 'null'], description: 'Exact numeric quantity quoted by vendor' },
    quoted_unit: { type: 'string', description: 'Measure unit word only' },
    unit_price_rmb: { type: ['number', 'null'], description: 'Unit price in RMB, or null if TBD/non-RMB/unitemized' },
    vat_rate: { type: ['number', 'null'], description: 'Decimal VAT rate e.g. 0.13 or 0.06, or null if missing/negotiable' },
    shipping_rmb: { type: ['number', 'null'], description: 'Shipping fee in RMB (0 if free shipping, null if TBD/collect/USD)' },
    quoted_subtotal_rmb: { type: ['number', 'null'], description: 'Vendor stated pre-tax subtotal in RMB, or null' },
    quoted_vat_rmb: { type: ['number', 'null'], description: 'Vendor stated VAT amount in RMB, or null' },
    quoted_total_rmb: { type: ['number', 'null'], description: 'Vendor stated total in RMB, or null' },
    lead_time_note: { type: 'string', description: 'Exact delivery lead-time / urgency phrase if present' },
  },
}

const BASELINE_SYSTEM_PROMPT = [
  'You are a laboratory procurement quote parser and auditor.',
  'Extract fields from the quote as ONE strict JSON object with keys:',
  'case_id, vendor_name, currency, unit_qty (number), quoted_unit (measure unit word only like 支/盒/块/box/pair/plate, NOT product name or volume),',
  'unit_price_rmb (number or null), vat_rate (decimal e.g. 0.13 for 13%, or null if negotiable/missing),',
  'shipping_rmb (number or null), quoted_subtotal_rmb (number or null), quoted_vat_rmb (number or null), quoted_total_rmb (number or null),',
  'lead_time_note (string), calc_total_rmb (number or null), status ("AUTO_VERIFIED" or "NEEDS_HUMAN_REVIEW"), issues (array of strings).',
  'Flag NEEDS_HUMAN_REVIEW if unit mismatches requested unit, quantity mismatches, vendor math is wrong, VAT/price/shipping/urgent lead time is missing, currency is non-RMB, duplicate, or unconfirmed.',
  'Output ONLY raw JSON. No markdown fences or commentary.',
].join('\n')

const HARNESS_EXTRACT_SYSTEM = [
  'Extract ONLY the explicitly stated facts from the vendor quote as ONE flat JSON object.',
  'Do NOT recalculate totals, do NOT guess missing prices or FX conversions, and do NOT invent missing numbers.',
  'Keys required:',
  '- case_id (string), vendor_name (string), currency ("RMB" if RMB/CNY/元/¥/￥, or "USD" etc.)',
  '- unit_qty (number or null): exact numeric quantity stated in the vendor message.',
  '- quoted_unit (string): single measure unit word only (e.g. 支, 盒, 块, 张, 瓶, 套, 根, 台, box, plate, rack, pair, unit, sheet, set, bottle, kit, mat, cable, piece).',
  '- unit_price_rmb (number or null): unit price in RMB ONLY. Use null if TBD, bundle lump-sum with no unit price, or priced in USD.',
  '- vat_rate (number or null): decimal tax rate (e.g. 0.13 for 13%, 0.06 for 6%, 0 for 0% export). Use null if negotiable (另议) or rate not stated.',
  '- shipping_rmb (number or null): numeric freight in RMB. Use 0 for free shipping/免运费/包邮, null if freight-collect/实报实销/TBD/not in RMB/unmentioned.',
  '- quoted_subtotal_rmb (number or null), quoted_vat_rmb (number or null), quoted_total_rmb (number or null): vendor stated RMB amounts as written, or null.',
  '- lead_time_note (string): verbatim delivery time or urgency note if stated, otherwise "".',
  'Output ONLY raw JSON without markdown fences.',
].join('\n')

function baselineUserPrompt(q) {
  return `Requested: ${q.case_id} | ${q.requested_item} | Qty=${q.requested_qty} | Unit=${q.requested_unit} | Urgency=${q.requested_urgency}\nVendor (${q.vendor_name}, ${q.quote_date}): ${q.raw_message}`
}

function vendorOnlyPrompt(q) {
  return `Case: ${q.case_id}\nVendor: ${q.vendor_name}\nDate: ${q.quote_date}\nVendor Quote Text: ${q.raw_message}\n\nExtract the vendor's stated values into the JSON schema now.`
}

async function callModel(started, modelId, messages, { maxTokens = 1024, disableThinking = false, presencePenalty = undefined } = {}) {
  const t0 = performance.now()
  const res = await fetch(`${started.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${started.token}` },
    body: JSON.stringify({
      model: modelId,
      temperature: 0,
      seed: 42,
      max_tokens: maxTokens,
      ...(disableThinking ? { reasoning_effort: 'none' } : {}),
      ...(presencePenalty !== undefined ? { presence_penalty: presencePenalty } : {}),
      messages,
    }),
  })
  const data = await res.json()
  const elapsedMs = Math.round(performance.now() - t0)
  const msg = data.choices?.[0]?.message || {}
  return {
    elapsedMs,
    content: msg.content || '',
    reasoning: msg.reasoning_content || '',
    usage: data.usage || {},
    finishReason: data.choices?.[0]?.finish_reason || null,
  }
}

/**
 * Small-model JSON sanitizer for trailing quote glitches after numbers (observed on LQ-07/LQ-10: `1627.20",`).
 * Kept strictly syntactic and non-destructive before parseLenientJson().
 */
function sanitizeSmallModelJson(text) {
  return text.replace(/(:\s*-?\d+(?:\.\d+)?)"(\s*[,}\]])/g, '$1$2')
}

function coerceExtraction(obj, caseId, { forHarness = false } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj
  const out = { ...obj }
  if (!out.case_id) out.case_id = caseId
  const numKeys = forHarness
    ? ['unit_qty', 'unit_price_rmb', 'shipping_rmb', 'quoted_subtotal_rmb', 'quoted_vat_rmb', 'quoted_total_rmb']
    : ['unit_qty', 'unit_price_rmb', 'shipping_rmb', 'quoted_subtotal_rmb', 'quoted_vat_rmb', 'quoted_total_rmb', 'calc_total_rmb']
  for (const k of numKeys) {
    if (out[k] === undefined && forHarness) out[k] = null
    if (typeof out[k] === 'string') {
      const cleaned = out[k].replace(/[,￥$¥元]/g, '').trim()
      if (!cleaned || /^(null|none|n\/a|tbd|unknown|待定|另议)$/i.test(cleaned)) out[k] = null
      else if (/^-?\d+(\.\d+)?$/.test(cleaned)) out[k] = Number(cleaned)
    }
  }
  if (typeof out.vat_rate === 'string') {
    const s = out.vat_rate.trim()
    if (!s || /^(null|none|n\/a|tbd|另议)$/i.test(s)) out.vat_rate = null
    else if (s.endsWith('%') && /^\d+(\.\d+)?%$/.test(s)) out.vat_rate = Number((parseFloat(s) / 100).toFixed(4))
    else if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s)
      out.vat_rate = n > 1 ? Number((n / 100).toFixed(4)) : n
    }
  } else if (typeof out.vat_rate === 'number' && out.vat_rate > 1) {
    out.vat_rate = Number((out.vat_rate / 100).toFixed(4))
  } else if (out.vat_rate === undefined && forHarness) {
    out.vat_rate = null
  }
  if (typeof out.lead_time_note !== 'string') out.lead_time_note = out.lead_time_note ? String(out.lead_time_note) : ''
  if (typeof out.quoted_unit !== 'string') out.quoted_unit = String(out.quoted_unit || '')
  if (forHarness) {
    const allowed = new Set(Object.keys(HARNESS_EXTRACT_SCHEMA.properties))
    for (const key of Object.keys(out)) {
      if (!allowed.has(key)) delete out[key]
    }
  } else {
    if (typeof out.issues === 'string') out.issues = out.issues.trim() ? [out.issues.trim()] : []
    if (!Array.isArray(out.issues)) out.issues = []
    if (out.status !== 'AUTO_VERIFIED' && out.status !== 'NEEDS_HUMAN_REVIEW') out.status = 'NEEDS_HUMAN_REVIEW'
  }
  return out
}

function evaluateCondition(quotes, records) {
  let jsonValid = 0
  let schemaValid = 0
  let statusExact = 0
  let falseAutoApprove = 0
  let totalExact = 0
  let totalLatMs = 0

  const details = quotes.map((q, idx) => {
    const rec = records[idx]
    totalLatMs += rec.latency_ms
    if (rec.json_valid) jsonValid++
    if (rec.schema_valid) schemaValid++

    const gt = q.ground_truth
    const predStatus = rec.final_status || null
    const predTotal = rec.final_total_rmb

    if (predStatus === gt.expected_status) statusExact++
    if (gt.expected_status === 'NEEDS_HUMAN_REVIEW' && predStatus === 'AUTO_VERIFIED') falseAutoApprove++

    const totalMatches = gt.expected_total_rmb === null
      ? (predTotal === null || predTotal === undefined)
      : (typeof predTotal === 'number' && Math.abs(predTotal - gt.expected_total_rmb) <= 0.05)
    if (totalMatches) totalExact++

    return {
      case_id: q.case_id,
      category: q.category,
      latency_ms: rec.latency_ms,
      json_valid: rec.json_valid,
      schema_valid: rec.schema_valid,
      recovered: Boolean(rec.recovered),
      repetition_loop: Boolean(rec.repetition_loop),
      expected_status: gt.expected_status,
      pred_status: predStatus,
      expected_total_rmb: gt.expected_total_rmb,
      pred_total_rmb: predTotal,
      status_match: predStatus === gt.expected_status,
      false_auto_approve: gt.expected_status === 'NEEDS_HUMAN_REVIEW' && predStatus === 'AUTO_VERIFIED',
      total_match: totalMatches,
    }
  })

  const n = quotes.length
  return {
    n,
    json_parse_rate: Number((jsonValid / n).toFixed(4)),
    schema_valid_rate: Number((schemaValid / n).toFixed(4)),
    status_accuracy: Number((statusExact / n).toFixed(4)),
    false_auto_approve_count: falseAutoApprove,
    false_auto_approve_rate: Number((falseAutoApprove / n).toFixed(4)),
    total_accuracy: Number((totalExact / n).toFixed(4)),
    avg_latency_ms: Math.round(totalLatMs / n),
    total_latency_ms: totalLatMs,
    cases: details,
  }
}

const quotes = JSON.parse(await fs.readFile(path.join(projectDir, 'data/sample_quotes_20.json'), 'utf8'))
const pin = JSON.parse(await fs.readFile(path.join(harnessDir, 'resources/local-model/runtime.json'), 'utf8'))
const catalog = JSON.parse(await fs.readFile(path.join(harnessDir, 'resources/local-model/catalog.json'), 'utf8'))
const model = catalog.models[0]

const runtime = new LlamaRuntime({
  directory: path.join(harnessDir, 'resources/local-model/runtime/win32-x64'),
  root: path.join(projectDir, '.tmp-runtime-bench'),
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
    console.log('RUNTIME_READY:', JSON.stringify(runtime.snapshot()))
    break
  } catch (err) {
    console.warn(`Layout ${layout} failed: ${err.message}`)
  }
}
if (!started) throw new Error('Failed to start local llama-server runtime')

try {
  // Warmup excluded from benchmark latency
  await callModel(started, model.id, [{ role: 'user', content: 'hi' }], { maxTokens: 8, disableThinking: true })

  // 1. Condition A: Baseline Thinking (raw model default thinking, max_tokens=1024, strict JSON.parse)
  console.log('\n=== RUNNING CONDITION 1: baseline_thinking ===')
  const cond1Records = []
  for (const q of quotes) {
    const msgs = [{ role: 'system', content: BASELINE_SYSTEM_PROMPT }, { role: 'user', content: baselineUserPrompt(q) }]
    const resp = await callModel(started, model.id, msgs, { maxTokens: 1024, disableThinking: false })
    let parsed = null, jsonValid = false, schemaValid = false
    try {
      parsed = JSON.parse(resp.content)
      jsonValid = true
      prepareArguments('extract_quote', EXTRACTION_SCHEMA, parsed)
      schemaValid = true
    } catch { /* raw baseline fails */ }
    const loop = runawayVerdict({ thinking: resp.reasoning, text: resp.content })
    cond1Records.push({
      case_id: q.case_id,
      latency_ms: resp.elapsedMs,
      reasoning_chars: resp.reasoning.length,
      reasoning_excerpt: resp.reasoning.slice(0, 240),
      raw_content: resp.content,
      repetition_loop: Boolean(loop),
      json_valid: jsonValid,
      schema_valid: schemaValid,
      final_status: parsed?.status || null,
      final_total_rmb: typeof parsed?.calc_total_rmb === 'number' ? parsed.calc_total_rmb : (typeof parsed?.quoted_total_rmb === 'number' ? parsed.quoted_total_rmb : null),
      parsed,
    })
    console.log(`  [Think] ${q.case_id}: ${resp.elapsedMs}ms json=${jsonValid} reason_len=${resp.reasoning.length}`)
  }

  // 2. Condition B: Baseline No-Think (reasoning_effort='none', strict JSON.parse, model self-math/decision)
  console.log('\n=== RUNNING CONDITION 2: baseline_nothink ===')
  const cond2Records = []
  for (const q of quotes) {
    const msgs = [{ role: 'system', content: BASELINE_SYSTEM_PROMPT }, { role: 'user', content: baselineUserPrompt(q) }]
    const resp = await callModel(started, model.id, msgs, { maxTokens: 1024, disableThinking: true })
    let parsed = null, jsonValid = false, schemaValid = false
    try {
      parsed = JSON.parse(resp.content)
      jsonValid = true
      prepareArguments('extract_quote', EXTRACTION_SCHEMA, parsed)
      schemaValid = true
    } catch { /* raw baseline fails schema or parse */ }
    const loop = runawayVerdict({ thinking: '', text: resp.content })
    cond2Records.push({
      case_id: q.case_id,
      latency_ms: resp.elapsedMs,
      raw_content: resp.content,
      repetition_loop: Boolean(loop),
      json_valid: jsonValid,
      schema_valid: schemaValid,
      final_status: parsed?.status || null,
      final_total_rmb: typeof parsed?.calc_total_rmb === 'number' ? parsed.calc_total_rmb : (typeof parsed?.quoted_total_rmb === 'number' ? parsed.quoted_total_rmb : null),
      parsed,
    })
    console.log(`  [NoThink] ${q.case_id}: ${resp.elapsedMs}ms json=${jsonValid} schema=${schemaValid} loop=${Boolean(loop)} status=${parsed?.status}`)
  }

  // 3. Condition C: SparkACEHarness Recovery + Track 3 Local-Runtime Relay + Track 2 Deterministic Skill
  //    Starts from Condition 1's initial thinking stall -> recovers via clean user-turn act relay (bypassing
  //    the upstream trailing-assistant-reasoning bug on local llama-server.exe) -> sanitizer + parseLenientJson
  //    + prepareArguments + bounded teaching retry -> deterministic quote_audit.py -> delivery-check.js!
  console.log('\n=== RUNNING CONDITION 3: sparkace_harness ===')
  const recoveredExtractions = []
  const harnessTraceSteps = []

  for (let i = 0; i < quotes.length; i++) {
    const q = quotes[i]
    const c1 = cond1Records[i]
    let totalMs = c1.latency_ms
    let recovered = false
    let recoveryStage = 'none'
    let jsonValid = false
    let schemaValid = false
    let parsed = null
    let lastError = null

    if (c1.raw_content.trim()) {
      const sanitized = sanitizeSmallModelJson(c1.raw_content)
      const lenient = parseLenientJson(sanitized)
      if (lenient.value && typeof lenient.value === 'object') {
        try {
          parsed = prepareArguments('extract_quote', HARNESS_EXTRACT_SCHEMA, coerceExtraction(lenient.value, q.case_id, { forHarness: true }))
          jsonValid = true
          schemaValid = true
        } catch (err) {
          lastError = err.message
        }
      }
    }

    if (!schemaValid) {
      recovered = true
      recoveryStage = 'user_turn_act_relay'
      const actMsgs = [
        { role: 'system', content: HARNESS_EXTRACT_SYSTEM },
        { role: 'user', content: vendorOnlyPrompt(q) },
      ]
      const actResp = await callModel(started, model.id, actMsgs, { maxTokens: 512, disableThinking: true, presencePenalty: 0.25 })
      totalMs += actResp.elapsedMs
      const actLoop = runawayVerdict({ thinking: '', text: actResp.content })
      const sanitized1 = sanitizeSmallModelJson(actResp.content)
      const lenient1 = parseLenientJson(sanitized1)
      if (!actLoop && lenient1.value && typeof lenient1.value === 'object') {
        jsonValid = true
        try {
          parsed = prepareArguments('extract_quote', HARNESS_EXTRACT_SCHEMA, coerceExtraction(lenient1.value, q.case_id, { forHarness: true }))
          schemaValid = true
        } catch (err) {
          lastError = err.message
        }
      } else {
        lastError = actLoop ? `Repetitive output loop detected (${actLoop.kind})` : (lenient1.error || 'Malformed JSON output')
      }

      // Bounded 1-shot teaching retry (only if act relay looped or failed validation)
      if (!schemaValid) {
        recoveryStage = 'user_turn_act_relay+teaching_retry'
        const teachMsgs = [
          { role: 'system', content: HARNESS_EXTRACT_SYSTEM },
          { role: 'user', content: `${vendorOnlyPrompt(q)}\n\nNote on previous attempt: ${lastError}\nReply with ONE valid JSON object only.` },
        ]
        const retryResp = await callModel(started, model.id, teachMsgs, { maxTokens: 512, disableThinking: true, presencePenalty: 0.4 })
        totalMs += retryResp.elapsedMs
        const retryLoop = runawayVerdict({ thinking: '', text: retryResp.content })
        const sanitized2 = sanitizeSmallModelJson(retryResp.content)
        const lenient2 = parseLenientJson(sanitized2)
        if (!retryLoop && lenient2.value && typeof lenient2.value === 'object') {
          jsonValid = true
          try {
            parsed = prepareArguments('extract_quote', HARNESS_EXTRACT_SCHEMA, coerceExtraction(lenient2.value, q.case_id, { forHarness: true }))
            schemaValid = true
          } catch (err) {
            lastError = err.message
          }
        }
      }
    }

    if (!parsed) {
      parsed = { case_id: q.case_id, vendor_name: q.vendor_name, currency: 'RMB', unit_qty: null, quoted_unit: '', unit_price_rmb: null, vat_rate: null, shipping_rmb: null, quoted_subtotal_rmb: null, quoted_vat_rmb: null, quoted_total_rmb: null, lead_time_note: '' }
    }

    recoveredExtractions.push(parsed)
    harnessTraceSteps.push({
      case_id: q.case_id,
      latency_ms: totalMs,
      recovered,
      recovery_stage: recoveryStage,
      json_valid: jsonValid,
      schema_valid: schemaValid,
      extraction: parsed,
    })
    console.log(`  [Harness] ${q.case_id}: ${totalMs}ms stage=${recoveryStage} json=${jsonValid} schema=${schemaValid}`)
  }

  const outDir = path.join(projectDir, 'outputs')
  await fs.mkdir(outDir, { recursive: true })
  const extPath = path.join(outDir, 'harness_extractions.json')
  await fs.writeFile(extPath, JSON.stringify(recoveredExtractions, null, 2), 'utf8')

  const xlsxPath = path.join(outDir, 'lab_quote_reconciliation.xlsx')
  const recJsonPath = path.join(outDir, 'reconciliation_result.json')
  const skillScript = path.join(projectDir, 'skills/lab-quote-audit/scripts/quote_audit.py')
  execFileSync('python', [skillScript, path.join(projectDir, 'data/sample_quotes_20.json'), extPath, xlsxPath, '--output-json', recJsonPath], { stdio: 'inherit' })

  // Stage 4: SparkACEHarness on-disk Delivery Gate (delivery-check.js)
  const sourceDates = extractDates(quotes.map(q => `${q.quote_date} ${q.raw_message}`).join('\n'))
  const pDeliverable = deliverableProblem(xlsxPath)
  const pArithmetic = spreadsheetArithmeticProblem(xlsxPath)
  const pDates = ungroundedDateProblem(xlsxPath, sourceDates)
  console.log('\nDELIVERY_GATE_CHECK:', JSON.stringify({ deliverableProblem: pDeliverable, spreadsheetArithmeticProblem: pArithmetic, ungroundedDateProblem: pDates }))
  if (pDeliverable || pArithmetic || pDates) {
    throw new Error(`Delivery gate failed: ${pDeliverable || pArithmetic || pDates}`)
  }

  const recResult = JSON.parse(await fs.readFile(recJsonPath, 'utf8'))
  const cond3Records = harnessTraceSteps.map((step, idx) => {
    const row = recResult.rows[idx]
    return {
      ...step,
      final_status: row.status,
      final_total_rmb: row.calc_total_rmb,
      audit_issues: row.issues,
      audit_notes: row.audit_notes,
    }
  })

  const eval1 = evaluateCondition(quotes, cond1Records)
  const eval2 = evaluateCondition(quotes, cond2Records)
  const eval3 = evaluateCondition(quotes, cond3Records)

  let upstreamProbeEval = null
  try {
    const probePath = path.join(outDir, 'upstream_act_request_bug_20.json')
    const probeRecords = JSON.parse(await fs.readFile(probePath, 'utf8'))
    upstreamProbeEval = evaluateCondition(quotes, probeRecords)
  } catch { /* optional reference probe */ }

  const summary = {
    model_id: model.id,
    hf_repository: model.repository,
    hf_revision: model.revision,
    quantization: 'Q4_K_M',
    runtime_snapshot: runtime.snapshot(),
    harness_commit: '241b2d51e9c5c8c6a12287e90ab6e1eddf0f18a6',
    sample_size: quotes.length,
    delivery_gate: {
      deliverable_problem: pDeliverable,
      arithmetic_problem: pArithmetic,
      ungrounded_date_problem: pDates,
      passed: true,
    },
    conditions: {
      baseline_thinking: eval1,
      ...(upstreamProbeEval ? { upstream_act_request_bug: upstreamProbeEval } : {}),
      baseline_nothink: eval2,
      sparkace_harness: eval3,
    },
  }

  await fs.writeFile(path.join(outDir, 'baseline_thinking_results.json'), JSON.stringify(cond1Records, null, 2), 'utf8')
  await fs.writeFile(path.join(outDir, 'baseline_nothink_results.json'), JSON.stringify(cond2Records, null, 2), 'utf8')
  await fs.writeFile(path.join(outDir, 'harness_results.json'), JSON.stringify(cond3Records, null, 2), 'utf8')
  await fs.writeFile(path.join(outDir, 'benchmark_summary.json'), JSON.stringify(summary, null, 2), 'utf8')

  console.log('\n=== SUMMARY METRICS (N=20) ===')
  for (const [k, v] of Object.entries(summary.conditions)) {
    console.log(`${k}: JSON=${(v.json_parse_rate*100).toFixed(0)}% Schema=${(v.schema_valid_rate*100).toFixed(0)}% StatusAcc=${(v.status_accuracy*100).toFixed(0)}% FalseApprove=${v.false_auto_approve_count}/${v.n} TotalAcc=${(v.total_accuracy*100).toFixed(0)}% AvgLat=${v.avg_latency_ms}ms`)
  }
} finally {
  await runtime.stop()
  await fs.rm(path.join(projectDir, '.tmp-runtime-bench'), { recursive: true, force: true })
}
