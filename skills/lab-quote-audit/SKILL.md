---
name: lab-quote-audit
display_name: Audit & Reconcile Procurement Quotes
description: "Validate extracted vendor quote rows deterministically (unit match, arithmetic, VAT, freight, duplicate, urgency, currency), route uncertain rows to human review, and build a formula-verified Excel reconciliation workbook."
version: 1.0.0
metadata:
  sparkaceharness-executor: operations.json
  sparkaceharness-route-inputs: ".json .csv .xlsx"
  sparkaceharness-route-words: "报价 采购 核对 对账 税率 运费 单位 审批 台账 excel xlsx"
  sparkaceharness-route-english-words: "quote quotes procurement audit reconcile vat freight unit invoice spreadsheet xlsx"
---

# LabQuoteCheck: Deterministic Procurement Quote Reconciliation

Use this structured skill whenever reconciling vendor quotes from raw messages or JSON extractions into an auditable Excel deliverable.

## Rules

1. Never compute totals, VAT, or pass/review decisions in freehand prose. Always pass extracted quote fields through `skills_op_lab_quote_audit_reconcile`.
2. If any vendor quote has missing unit price, missing VAT rate, missing shipping fee, non-RMB currency without locked rate, unit/quantity mismatch, arithmetic discrepancy, duplicate vendor+item+date, price conflict, or urgency conflict, it MUST be marked `NEEDS_HUMAN_REVIEW` with explicit issue codes.
3. Inspect the generated `.xlsx` workbook on disk and verify formulas and review counts before finishing.
