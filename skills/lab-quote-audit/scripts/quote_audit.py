"""Deterministic procurement quote reconciliation & Excel deliverable generator.

Used both as a SparkACEHarness structured skill (`operations.json` -> `reconcile_quotes`)
and as a standalone CLI verifier.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter


UNIT_CANONICAL = {
    "tube": "tube",
    "tubes": "tube",
    "支": "tube",
    "根": "piece",
    "box": "box",
    "boxes": "box",
    "盒": "box",
    "plate": "plate",
    "plates": "plate",
    "块": "plate",
    "板": "plate",
    "rack": "rack",
    "racks": "rack",
    "盒/架": "rack",
    "架": "rack",
    "排": "rack",
    "unit": "unit",
    "units": "unit",
    "个": "unit",
    "台": "unit",
    "piece": "piece",
    "pieces": "piece",
    "pc": "piece",
    "pcs": "piece",
    "张": "sheet",
    "sheet": "sheet",
    "sheets": "sheet",
    "片": "sheet",
    "board": "board",
    "boards": "board",
    "bottle": "bottle",
    "bottles": "bottle",
    "瓶": "bottle",
    "set": "set",
    "sets": "set",
    "套": "set",
    "kit": "kit",
    "kits": "kit",
    "mat": "mat",
    "mats": "mat",
    "cable": "cable",
    "cables": "cable",
    "pair": "pair",
    "pairs": "pair",
    "对": "pair",
    "双": "pair",
}


def normalize_unit(raw: Any) -> str:
    if raw is None:
        return ""
    s = str(raw).strip().lower()
    if s in UNIT_CANONICAL:
        return UNIT_CANONICAL[s]
    for token, canon in UNIT_CANONICAL.items():
        if token in s:
            return canon
    return s


def to_float(val: Any) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return float(val)
    s = str(val).strip()
    if not s or s.lower() in {"null", "none", "n/a", "tbd", "unknown", "待定", "待确认", "未标", "另议"}:
        return None
    s = re.sub(r"[,￥$¥元]", "", s)
    m = re.search(r"-?\d+(?:\.\d+)?", s)
    return float(m.group(0)) if m else None


def normalize_vat_rate(raw: Any) -> float | None:
    num = to_float(raw)
    if num is None:
        return None
    if isinstance(raw, str) and "%" in raw:
        return round(num / 100.0, 4)
    if num > 1.0:
        return round(num / 100.0, 4)
    return round(num, 4)


def parse_lead_time_days(text: str | None) -> int | None:
    if not text:
        return None
    t = str(text).lower()
    if any(k in t for k in ["unconfirmed", "待定", "未确认", "restock", "pending"]):
        return None
    if "24h" in t or "次日" in t or "overnight" in t:
        return 1
    m_week = re.search(r"(\d+)\s*(?:-\s*(\d+))?\s*(?:周|weeks?|wk)", t)
    if m_week:
        hi = int(m_week.group(2) or m_week.group(1))
        return hi * 7
    m_day = re.search(r"(\d+)\s*(?:-\s*(\d+))?\s*(?:个?工作日|天|days?)", t)
    if m_day:
        return int(m_day.group(2) or m_day.group(1))
    return None


def audit_single_quote(quote: dict[str, Any], ext: dict[str, Any], seen_keys: dict[tuple[str, str, str], str]) -> dict[str, Any]:
    issues: list[str] = []
    notes: list[str] = []
    raw_msg = quote.get("raw_message", "")
    raw_lower = raw_msg.lower()

    currency = str(ext.get("currency") or "RMB").strip().upper()
    if currency in {"CNY", "RMB", "元", "¥", "￥"}:
        currency = "RMB"
    if currency != "RMB" or ("usd" in raw_lower and "exchange rate not locked" in raw_lower):
        issues.append("NON_RMB_CURRENCY")
        notes.append(f"Currency is {currency}; RMB exchange rate not locked.")

    qty = to_float(ext.get("unit_qty"))
    unit_price = to_float(ext.get("unit_price_rmb"))
    vat_rate = normalize_vat_rate(ext.get("vat_rate"))
    shipping = to_float(ext.get("shipping_rmb"))
    quoted_subtotal = to_float(ext.get("quoted_subtotal_rmb"))
    quoted_vat = to_float(ext.get("quoted_vat_rmb"))
    quoted_total = to_float(ext.get("quoted_total_rmb"))

    has_collect_or_tbd_freight = any(k in raw_lower for k in ["到付", "实报实销", "待仓库", "核重后", "freight collect", "shipping tbd"])
    has_explicit_free_freight = any(k in raw_lower for k in ["免运费", "包邮", "free shipping", "运费 0", "运费0元"])
    if shipping is None and currency == "RMB" and not has_collect_or_tbd_freight:
        if has_explicit_free_freight:
            shipping = 0.0
        elif quoted_total is not None and qty is not None and unit_price is not None and vat_rate is not None:
            cand_sub = round(qty * unit_price, 2)
            cand_tax = round(cand_sub * vat_rate, 2)
            if abs(quoted_total - round(cand_sub + cand_tax, 2)) <= 0.05:
                shipping = 0.0

    req_qty = float(quote["requested_qty"])
    req_unit = normalize_unit(quote["requested_unit"])
    ext_unit = normalize_unit(ext.get("quoted_unit"))

    if ext_unit and req_unit and ext_unit != req_unit:
        # Special guard: boards/plates/pieces/kits synonym alignment check; box vs tube or pair vs piece MUST flag!
        compat = {("board", "plate"), ("board", "unit"), ("piece", "unit"), ("kit", "box")}
        if (req_unit, ext_unit) not in compat and (ext_unit, req_unit) not in compat:
            issues.append("UNIT_MISMATCH")
            notes.append(f"Requested '{quote['requested_unit']}' ({req_unit}) vs quoted '{ext.get('quoted_unit')}' ({ext_unit}).")
    elif not ext_unit and any(k in raw_lower for k in ["每盒500支", "pairs", "2 pcs/pair"]):
        issues.append("UNIT_MISMATCH")
        notes.append("Source text contains packaging unit mismatch cue while extracted unit was blank.")

    if qty is None:
        issues.append("MISSING_QUANTITY")
        notes.append("Extracted quantity is missing.")
    elif abs(qty - req_qty) > 1e-6:
        issues.append("QUANTITY_MISMATCH")
        notes.append(f"Requested qty {req_qty:g} vs quoted qty {qty:g}.")

    if currency == "RMB":
        if unit_price is None or unit_price <= 0:
            issues.append("MISSING_UNIT_PRICE")
            notes.append("Unit price in RMB is missing or unconfirmed.")
        if vat_rate is None:
            issues.append("MISSING_VAT_RATE")
            notes.append("VAT rate is missing or 'negotiable'.")
        if shipping is None:
            issues.append("MISSING_SHIPPING")
            notes.append("Shipping cost is missing or billed on actual receipt.")

    # Source-evidence ambiguity checks (never trust LLM optimism on unconfirmed terms)
    if any(k in raw_lower for k in ["口头改成", "待书面确认", "原邮件写了", "上次报"]):
        issues.append("PRICE_CONFLICT_UNCONFIRMED")
        notes.append("Conflicting verbal vs written unit price requires confirmation.")

    lead_note = str(ext.get("lead_time_note") or "") + " " + raw_msg
    lead_days = parse_lead_time_days(lead_note)
    if quote.get("requested_urgency") == "urgent":
        if any(k in raw_lower for k in ["不支持加急", "4-6周", "4–6周"]):
            issues.append("URGENCY_CONFLICT")
            notes.append("Urgent request conflicts with vendor lead-time constraint.")
        elif lead_days is None:
            issues.append("MISSING_URGENT_LEADTIME")
            notes.append("Urgent item lacks a confirmed delivery lead time.")
        elif lead_days > 3:
            issues.append("URGENCY_CONFLICT")
            notes.append(f"Urgent item has {lead_days}-day lead time (>3 days).")

    # Duplicate check across the batch
    dedup_key = (
        str(quote.get("vendor_name", "")).strip().lower(),
        str(quote.get("requested_item", "")).strip().lower(),
        str(quote.get("quote_date", "")).strip().lower(),
    )
    if dedup_key in seen_keys:
        issues.append("DUPLICATE_QUOTE")
        notes.append(f"Matches earlier quote {seen_keys[dedup_key]} for same vendor/item/date.")
    else:
        seen_keys[dedup_key] = quote["case_id"]

    # Deterministic arithmetic verification
    calc_subtotal = None
    calc_vat = None
    calc_total = None
    if currency == "RMB" and qty is not None and unit_price is not None:
        calc_subtotal = round(qty * unit_price, 2)
        if vat_rate is not None:
            calc_vat = round(calc_subtotal * vat_rate, 2)
            if shipping is not None:
                calc_total = round(calc_subtotal + calc_vat + shipping, 2)

    if calc_subtotal is not None and quoted_subtotal is not None and abs(quoted_subtotal - calc_subtotal) > 0.05:
        if "ARITHMETIC_MISMATCH" not in issues:
            issues.append("ARITHMETIC_MISMATCH")
        notes.append(f"Quoted subtotal {quoted_subtotal:.2f} != {qty:g}*{unit_price:.2f}={calc_subtotal:.2f}.")
    if calc_vat is not None and quoted_vat is not None and abs(quoted_vat - calc_vat) > 0.05:
        if "ARITHMETIC_MISMATCH" not in issues:
            issues.append("ARITHMETIC_MISMATCH")
        notes.append(f"Quoted VAT {quoted_vat:.2f} != {calc_vat:.2f}.")
    if calc_total is not None and quoted_total is not None and abs(quoted_total - calc_total) > 0.05:
        if "ARITHMETIC_MISMATCH" not in issues:
            issues.append("ARITHMETIC_MISMATCH")
        notes.append(f"Quoted total {quoted_total:.2f} != {calc_total:.2f}.")

    # Deduplicate issues preserving order
    unique_issues = list(dict.fromkeys(issues))
    status = "AUTO_VERIFIED" if not unique_issues else "NEEDS_HUMAN_REVIEW"

    return {
        "case_id": quote["case_id"],
        "category": quote["category"],
        "vendor_name": quote["vendor_name"],
        "quote_date": quote["quote_date"],
        "requested_item": quote["requested_item"],
        "requested_qty": quote["requested_qty"],
        "requested_unit": quote["requested_unit"],
        "requested_urgency": quote["requested_urgency"],
        "currency": currency,
        "extracted_qty": qty,
        "extracted_unit": ext.get("quoted_unit") or "",
        "unit_price_rmb": unit_price if currency == "RMB" else None,
        "vat_rate": vat_rate,
        "shipping_rmb": shipping if currency == "RMB" else None,
        "quoted_total_rmb": quoted_total if currency == "RMB" else None,
        "calc_subtotal_rmb": calc_subtotal,
        "calc_vat_rmb": calc_vat,
        "calc_total_rmb": calc_total,
        "lead_time_days": lead_days,
        "status": status,
        "issues": unique_issues,
        "audit_notes": " ".join(notes) if notes else "All checks passed (unit, arithmetic, VAT, freight, urgency, uniqueness).",
        "source_excerpt": raw_msg[:140] + ("..." if len(raw_msg) > 140 else ""),
    }


def write_reconciliation_workbook(rows: list[dict[str, Any]], output_xlsx: Path) -> None:
    wb = Workbook()
    ws = wb.active
    ws.title = "Reconciliation"

    headers = [
        "Case_ID",           # A
        "Vendor",            # B
        "Quote_Date",        # C
        "Item",              # D
        "Req_Qty",           # E
        "Req_Unit",          # F
        "Ext_Qty",           # G
        "Ext_Unit",          # H
        "Unit_Price_RMB",    # I
        "Calc_Subtotal",     # J = ROUND(G*I,2)
        "VAT_Rate",          # K
        "Calc_VAT",          # L = ROUND(J*K,2)
        "Shipping_RMB",      # M
        "Quoted_Total_RMB",  # N
        "Calc_Total_RMB",    # O = ROUND(J+L+M,2)
        "Variance_RMB",      # P = IF(AND(ISNUMBER(N),ISNUMBER(O)),ROUND(N-O,2),"")
        "Urgency",           # Q
        "Audit_Status",      # R
        "Issue_Codes",       # S
        "Audit_Notes",       # T
        "Source_Excerpt",    # U
    ]

    header_fill = PatternFill("solid", fgColor="1E293B")
    header_font = Font(name="Calibri", size=11, bold=True, color="FFFFFF")
    ok_fill = PatternFill("solid", fgColor="DCFCE7")
    ok_font = Font(name="Calibri", size=10, bold=True, color="166534")
    rev_fill = PatternFill("solid", fgColor="FEE2E2")
    rev_font = Font(name="Calibri", size=10, bold=True, color="991B1B")
    thin = Side(style="thin", color="CBD5E1")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    ws.append(headers)
    for col_idx in range(1, len(headers) + 1):
        cell = ws.cell(row=1, column=col_idx)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = border
    ws.row_dimensions[1].height = 28

    for idx, item in enumerate(rows, start=2):
        # Write raw inputs; put Excel formulas in J, L, O, P whenever numeric inputs exist!
        can_sub = item["extracted_qty"] is not None and item["unit_price_rmb"] is not None
        can_vat = can_sub and item["vat_rate"] is not None
        can_tot = can_vat and item["shipping_rmb"] is not None

        row_vals = [
            item["case_id"],
            item["vendor_name"],
            item["quote_date"],
            item["requested_item"],
            item["requested_qty"],
            item["requested_unit"],
            item["extracted_qty"],
            item["extracted_unit"],
            item["unit_price_rmb"],
            f'=IF(AND(ISNUMBER(G{idx}),ISNUMBER(I{idx})),ROUND(G{idx}*I{idx},2),"")' if can_sub else None,
            item["vat_rate"],
            f'=IF(AND(ISNUMBER(J{idx}),ISNUMBER(K{idx})),ROUND(J{idx}*K{idx},2),"")' if can_vat else None,
            item["shipping_rmb"],
            item["quoted_total_rmb"],
            f'=IF(AND(ISNUMBER(J{idx}),ISNUMBER(L{idx}),ISNUMBER(M{idx})),ROUND(J{idx}+L{idx}+M{idx},2),"")' if can_tot else None,
            f'=IF(AND(ISNUMBER(N{idx}),ISNUMBER(O{idx})),ROUND(N{idx}-O{idx},2),"")' if can_tot and item["quoted_total_rmb"] is not None else None,
            item["requested_urgency"],
            item["status"],
            ", ".join(item["issues"]) if item["issues"] else "NONE",
            item["audit_notes"],
            item["source_excerpt"],
        ]
        ws.append(row_vals)
        for col_idx in range(1, len(headers) + 1):
            cell = ws.cell(row=idx, column=col_idx)
            cell.border = border
            cell.alignment = Alignment(vertical="center", wrap_text=(col_idx in (4, 19, 20, 21)))
            if col_idx in (9, 10, 12, 13, 14, 15, 16):
                cell.number_format = '#,##0.00'
            elif col_idx == 11:
                cell.number_format = '0.0%'
            if col_idx == 18:
                if item["status"] == "AUTO_VERIFIED":
                    cell.fill = ok_fill
                    cell.font = ok_font
                else:
                    cell.fill = rev_fill
                    cell.font = rev_font

    last_data_row = len(rows) + 1
    total_row_idx = last_data_row + 1
    ws.cell(row=total_row_idx, column=1, value="Verified_Subtotal_Total")
    ws.cell(row=total_row_idx, column=15, value=f'=SUMIF(R2:R{last_data_row},"AUTO_VERIFIED",O2:O{last_data_row})')
    ws.cell(row=total_row_idx, column=15).number_format = '#,##0.00'
    ws.cell(row=total_row_idx, column=15).font = Font(bold=True)
    ws.cell(row=total_row_idx, column=1, value="Verified_Spend_Total").font = Font(bold=True)

    widths = {1: 10, 2: 22, 3: 12, 4: 34, 5: 9, 6: 9, 7: 9, 8: 10, 9: 14, 10: 14, 11: 10, 12: 12, 13: 13, 14: 15, 15: 15, 16: 13, 17: 10, 18: 20, 19: 26, 20: 42, 21: 48}
    for col_idx, w in widths.items():
        ws.column_dimensions[get_column_letter(col_idx)].width = w
    ws.freeze_panes = "A2"

    # Sheet 2: Summary Dashboard (placed first for reviewers)
    summary = wb.create_sheet("Summary", 0)
    summary.append(["LabQuoteCheck Procurement Audit Summary", "Value", "Verification Rule"])
    for col_idx in (1, 2, 3):
        c = summary.cell(row=1, column=col_idx)
        c.fill = header_fill
        c.font = header_font
        c.border = border

    summary_rows = [
        ("Total Quotes Processed", f"=COUNTA(Reconciliation!A2:A{last_data_row})", "Count of all reconciled vendor quote IDs"),
        ("Auto-Verified Safe to Order", f'=COUNTIF(Reconciliation!R2:R{last_data_row},"AUTO_VERIFIED")', "All unit, VAT, freight, arithmetic, urgency, and uniqueness checks pass"),
        ("Routed to Human Review", f'=COUNTIF(Reconciliation!R2:R{last_data_row},"NEEDS_HUMAN_REVIEW")', "Missing field, arithmetic mismatch, unit mismatch, duplicate, or conflict"),
        ("Auto-Verified Approved Spend (RMB)", f'=SUMIF(Reconciliation!R2:R{last_data_row},"AUTO_VERIFIED",Reconciliation!O2:O{last_data_row})', "Only AUTO_VERIFIED rows enter automatic budget spend"),
        ("Arithmetic Discrepancies Flagged", f'=COUNTIF(Reconciliation!S2:S{last_data_row},"*ARITHMETIC_MISMATCH*")', "Vendor stated total or subtotal differs from deterministic calculation"),
        ("Missing Field / Ambiguity Flagged", f'=COUNTIF(Reconciliation!S2:S{last_data_row},"*MISSING_*")', "Unconfirmed unit price, VAT rate, freight, or urgent lead time"),
    ]
    for r_idx, (label, formula, desc) in enumerate(summary_rows, start=2):
        summary.cell(row=r_idx, column=1, value=label).border = border
        val_cell = summary.cell(row=r_idx, column=2, value=formula)
        val_cell.border = border
        val_cell.font = Font(bold=True)
        if "RMB" in label:
            val_cell.number_format = '#,##0.00'
        summary.cell(row=r_idx, column=3, value=desc).border = border

    summary.column_dimensions["A"].width = 36
    summary.column_dimensions["B"].width = 18
    summary.column_dimensions["C"].width = 64

    output_xlsx.parent.mkdir(parents=True, exist_ok=True)
    wb.save(output_xlsx)


def reconcile_quotes(
    quotes_file: Path | str,
    extractions_file: Path | str,
    output_xlsx: Path | str,
    output_json: Path | str = "outputs/reconciliation_result.json",
    workspace_dir: Path | str | None = None,
) -> dict[str, Any]:
    base_dir = Path(workspace_dir) if workspace_dir else None
    quotes_path = Path(quotes_file)
    ext_path = Path(extractions_file)
    xlsx_path = Path(output_xlsx)
    json_path = Path(output_json)
    if base_dir is not None:
        if not quotes_path.is_absolute():
            quotes_path = base_dir / quotes_path
        if not ext_path.is_absolute():
            ext_path = base_dir / ext_path
        if not xlsx_path.is_absolute():
            xlsx_path = base_dir / xlsx_path
        if not json_path.is_absolute():
            json_path = base_dir / json_path

    quotes = json.loads(quotes_path.read_text(encoding="utf-8"))
    raw_ext = json.loads(ext_path.read_text(encoding="utf-8"))
    ext_by_id = {item["case_id"]: item for item in raw_ext if isinstance(item, dict) and item.get("case_id")}

    seen_keys: dict[tuple[str, str, str], str] = {}
    audited_rows: list[dict[str, Any]] = []
    for q in quotes:
        ext = ext_by_id.get(q["case_id"], {})
        audited_rows.append(audit_single_quote(q, ext, seen_keys))

    write_reconciliation_workbook(audited_rows, xlsx_path)

    auto_count = sum(1 for r in audited_rows if r["status"] == "AUTO_VERIFIED")
    review_count = len(audited_rows) - auto_count
    verified_spend = round(sum(r["calc_total_rmb"] or 0.0 for r in audited_rows if r["status"] == "AUTO_VERIFIED"), 2)

    result = {
        "total_cases": len(audited_rows),
        "auto_verified_count": auto_count,
        "needs_human_review_count": review_count,
        "verified_spend_rmb": verified_spend,
        "output_xlsx": str(xlsx_path),
        "rows": audited_rows,
    }
    json_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return result


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Deterministic procurement quote audit")
    parser.add_argument("quotes_file")
    parser.add_argument("extractions_file")
    parser.add_argument("output_xlsx")
    parser.add_argument("--output-json", default="outputs/reconciliation_result.json")
    ns = parser.parse_args()
    summary = reconcile_quotes(ns.quotes_file, ns.extractions_file, ns.output_xlsx, ns.output_json)
    print(json.dumps({k: v for k, v in summary.items() if k != "rows"}, ensure_ascii=False))
