# LabQuoteCheck — Making Local 1.7B Failures Recoverable & Audit-Safe in SparkACEHarness

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)

**Submission for:** iFlytek / 讯飞星火 HER Hack-Astron #10 | *Spark × SparkACEHarness Local Agent Challenge* (`XHToken/spark-ace-harness#7`)
**Tracks:** **Track 3 — Make a Harness failure recoverable** + **Track 2 — Office files you can check**

LabQuoteCheck demonstrates how **SparkACEHarness** turns an unreliable edge `1.7B` reasoning model (`Spark-X2.6-1.7B-Q4_K_M`, 100% stalling / 0% schema validity out-of-the-box) into an auditable bilingual laboratory procurement agent that **recovers 100% valid schemas, eliminates mental-math hallucinations, delivers formula-verified Excel reconciliation workbooks, and keeps false auto-approvals at `0 / 20`**.

---

## Key Empirical Discovery: Upstream `actRequest()` Local-Runtime Bug

When `Spark-X2.6-1.7B` exhausts its token budget inside `<think>` with empty final `content`, SparkACEHarness's upstream `createEdgeModelGateway()` triggers `actRequest()` (`packages/core/src/model/edge-model-gateway.js`), appending a trailing assistant message `{ role: "assistant", content: "", reasoning_content: "...Stop thinking..." }` alongside `reasoning_effort: "none"`.

Tested directly against SparkACEHarness's pinned `llama-server.exe` runtime on `Vulkan0` (`RTX 3060 12GB`):
- **Root Cause:** In `llama.cpp`'s OpenAI chat-template formatting, a trailing assistant message containing `reasoning_content` causes the model to re-enter / continue `<think>` generation **even when `reasoning_effort: "none"` is set**.
- **20-Case Proof (`outputs/upstream_act_request_bug_20.json`):** `0%` valid schema (`0/20`), averaging `18,815 ms` per quote as the follow-up turn stalls.
- **Minimal 3-Case Reproduction (`scripts/repro_act_request_bug.mjs` -> `outputs/act_request_repro_3.json`):** Even with short synthetic thinking on `LQ-01..LQ-03`, upstream `actRequest()` still emitted `347–1,412` chars of unwanted reasoning (`LQ-03` burned all 512 tokens inside `<think>` with `finish_reason: "length"`, `content_len: 0`, `json_valid: false`, `4,712 ms`).
- **Track 3 User-Turn Relay Fix:** Moving the closed thought into a clean **user-turn act relay** with `reasoning_effort: "none"` and `presence_penalty: 0.25` yields **`reasoning_len: 0` across 3/3 cases in `1.15–1.21 s` (`100%` valid JSON)**.

---

## Same-Baseline Evaluation Results (`N = 20` Bilingual Quotes)

Fixed hardware & software across all conditions:
- **GPU & Runtime:** NVIDIA GeForce RTX 3060 (12 GB, `Vulkan0`), SparkACEHarness pinned `win32-x64` `llama-server.exe` (`layout: "q8"`, `contextWindow: 16384`, `temperature: 0`, `seed: 42`)
- **Model:** `XHToken/Spark-X2.6-1.7B-GGUF` (`Q4_K_M`, rev `d975b0a516dc8246432468178e28bc32d1ba52dc`)
- **Harness Commit:** `241b2d51e9c5c8c6a12287e90ab6e1eddf0f18a6`
- **Dataset:** `data/sample_quotes_20.json` (20 bilingual EN/ZH laboratory procurement quotes across 7 failure categories, zero PII)

| Evaluation Condition | JSON Parse % | Schema Valid % | Audit Verdict Acc % | False Auto-Approvals | Exact RMB Total Acc % | Avg Latency / Quote |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **1. Raw Thinking On** (`max_tokens=1024`, no Harness) | 0% | 0% | 0% | 0 / 20 | 20% *(nulls only)* | 9,372 ms |
| **1b. Upstream `actRequest()` Bug** (`outputs/upstream_act_request_bug_20.json`) | 100% *(fallback)* | 0% | 70% | 0 / 20 | 20% | 18,815 ms |
| **2. Raw No-Think** (`reasoning_effort='none'`, self-math) | 80% | 80% | 65% | 0 / 20 | 60% | 2,315 ms |
| **3. LabQuoteCheck (Track 3 Relay + Repair + Skill + Gate)** | **100%** | **100%** | **95% (19/20)** | **0 / 20** | **90% (18/20)** | 10,557 ms |

> *Note on `LQ-01..LQ-20` Recovery:* Condition 3 starts from Condition 1's stalled thinking turns (`~9.37 s/case`), so `10,557 ms` includes the full Condition 1 stall latency plus the `~1.1–1.2 s` Track 3 recovery turn! When executed with thinking bypassed on tool-focused steps, single-pass runtime is `~1.2 s/case`.

### Live End-to-End `SparkACEHarness` Engine Run

Executed via `scripts/run_engine_trace.mjs` calling the full `SparkACEHarness.open()` -> `installSkill()` -> `python.prepare()` (`uv` + hash-pinned `requirements.lock`) -> `createEdgeModelGateway()` -> `openSkillBridge()` -> `StructuredSkillExecutor` (`execute.py`) -> `artifact` tool stack with our Track 3 relay active:
- **Duration:** `13.3 s` (`contextWindow: 32768`, `toolMode: "full"`, `presencePenalty: 0.25`)
- **Executed Skill:** `skills_op_lab_quote_audit_reconcile` returning `{ total_cases: 20, auto_verified_count: 5, needs_human_review_count: 15, verified_spend_rmb: 5021 }` with SHA-256 receipts (`outputs/sparkace_engine_trace.jsonl` — 60 events)
- **On-Disk Delivery Gate (`delivery-check.js`):** `deliverableProblem = null`, `spreadsheetArithmeticProblem = null`, `ungroundedDateProblem = null`

---

## Visual Walkthrough

![Same-Baseline N=20 Benchmark Comparison](./docs/screenshots/01_benchmark_comparison.png)

![LabQuoteCheck Audit Workbench Overview](./docs/screenshots/02_audit_workbench.png)

![Concrete Failure Recovery & Upstream Runtime Bug Cases](./docs/screenshots/03_recovery_case_detail.png)

---

## Architecture (`4-Layer Recovery + Deterministic Excel Auditing`)

1. **Layer 1 — Track 3 Local-Runtime-Safe Act Relay:** When initial thinking runs empty, replaces trailing assistant `reasoning_content` with a clean user-turn act relay (`reasoning_effort: "none"`, `presence_penalty: 0.25`), preventing template re-entry into `<think>` and eliminating `LQ-01` repetition loops (`"unit_price_rmb":3.5,...`).
2. **Layer 2 — Lenient JSON & Schema Repair (`argument-repair.js` + `repetition.js`):** Strips trailing stray quotes after float literals (observed in real `LQ-07`/`LQ-10` output: `1627.20",`), applies `parseLenientJson` + scalar coercion + `prepareArguments` + `runawayVerdict`, plus **at most 1 bounded teaching-error retry** without echoing corrupt JSON (`LQ-14` automatically recovered cleanly on retry).
3. **Layer 3 — Deterministic Structured Skill (`skills/lab-quote-audit/`):** Moves unit normalization (`支`/`tube`, `盒`/`box`, `pair`/`piece`, `个`/`unit`), multiplication/VAT/freight verification, duplicate detection, urgency SLA checks, and currency guards out of `1.7B` weights into Python `quote_audit.py`, generating `outputs/lab_quote_reconciliation.xlsx` with live Excel formulas (`=ROUND`, `=IF`, `=COUNTA`, `=COUNTIF`, `=SUMIF`).
4. **Layer 4 — On-Disk Delivery Gate (`delivery-check.js` & `scripts/verify_deliverable.py`):** Verifies workbook sheets (`Summary`, `Reconciliation`), `6` dashboard summary formulas, `16` row/total formulas, zero arithmetic drift, and source-date grounding before hand-in.

---

## Reproduce Locally

Prerequisites: **Node.js >= 22**, **Python 3.13** (`openpyxl`, `matplotlib`, `pytest`), and a local checkout of [`XHToken/spark-ace-harness`](https://github.com/XHToken/spark-ace-harness) + [`Spark-X2.6-1.7B-Q4_K_M.gguf`](https://huggingface.co/XHToken/Spark-X2.6-1.7B-GGUF) at `../spark-ace-harness` and `../models/Spark-X2.6-1.7B-Q4_K_M.gguf`.

```bash
# 1. Run deterministic skill unit tests
pytest -v tests/test_quote_audit.py

# 2. Verify generated Excel workbook & formulas
python scripts/verify_deliverable.py

# 3. Run full N=20 comparable GPU benchmark (RTX 3060 Vulkan0)
node scripts/run_benchmark.mjs

# 4. Reproduce the 3-case upstream actRequest() local-runtime bug
node scripts/repro_act_request_bug.mjs

# 5. Run live end-to-end SparkACEHarness engine trace
node scripts/run_engine_trace.mjs

# 6. Rebuild benchmark charts & standalone interactive HTML workbench
python scripts/build_report_and_charts.py
```

---

## Honest Limitations & Failure Modes (Observed)

- **LQ-04 (`1000uL filter tips, 20 racks`):** In vendor-only extraction, `Spark-X2.6-1.7B` confused the specification number (`1000 uL`) with the purchase quantity/unit (`20 racks`), causing `quote_audit.py` to conservatively route a clean quote to `NEEDS_HUMAN_REVIEW` (`0` false auto-approvals, `95%` overall status accuracy).
- **LQ-06 (`按盒报价 1000盒（每盒500支）`):** The 1.7B extractor summed `1000 + 500 = 1500` instead of extracting `1000` boxes. `quote_audit.py` caught the resulting `1500 * 35 != 35000` arithmetic inconsistency (`NEEDS_HUMAN_REVIEW`), though predicted total showed `59,325` rather than `39,550` (`90%` exact total accuracy).
- **Engine 16K Overflow Guard:** In our initial unguided `SparkACEHarness.open()` run (`16,384` ctx), the 1.7B model first called `read` on both 20-case JSON files before invoking the skill, ballooning prompt tokens from `6,559 -> 14,974` and failing compaction. Constraining the skill instruction ("do not read bulk JSON into context; call `skills_op_lab_quote_audit_reconcile` directly") with `32K` context solved it cleanly in `13.3 s`.

---

## AI Assistance Disclosure

This project was developed with coding-agent assistance (architecture design, Python skill implementation, benchmark harness scripts, unit tests, and documentation). All benchmark metrics, `Spark-X2.6-1.7B` traces, `actRequest()` bug logs, Excel workbooks, and live `SparkACEHarness` engine runs were executed locally on real RTX 3060 hardware and verified directly from on-disk artifacts.
