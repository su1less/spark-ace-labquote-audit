"""Automated on-disk verification of LabQuoteCheck Excel and JSON deliverables."""
from __future__ import annotations

import json
import sys
from pathlib import Path

from openpyxl import load_workbook


def verify(xlsx_path: Path, json_path: Path, expected_cases: int = 20) -> dict:
    assert xlsx_path.exists() and xlsx_path.stat().st_size > 0, f"Missing or empty {xlsx_path}"
    assert json_path.exists() and json_path.stat().st_size > 0, f"Missing or empty {json_path}"

    data = json.loads(json_path.read_text(encoding="utf-8"))
    rows = data.get("rows", [])
    assert len(rows) == expected_cases, f"Expected {expected_cases} rows in JSON, got {len(rows)}"

    wb = load_workbook(xlsx_path, data_only=False)
    assert "Summary" in wb.sheetnames and "Reconciliation" in wb.sheetnames, f"Missing sheets: {wb.sheetnames}"

    summary_ws = wb["Summary"]
    rec_ws = wb["Reconciliation"]

    assert summary_ws.max_row >= 7, "Summary sheet has fewer rows than expected"
    assert rec_ws.max_row == expected_cases + 2, f"Expected {expected_cases + 2} rows in Reconciliation (header + {expected_cases} + total), got {rec_ws.max_row}"

    # Verify Summary formulas exist
    summary_formulas = [summary_ws.cell(r, 2).value for r in range(2, 8)]
    assert all(isinstance(v, str) and v.startswith("=") for v in summary_formulas), f"Summary formulas missing: {summary_formulas}"

    # Verify row-level formulas & mandatory review flags
    formula_count = 0
    for r in range(2, expected_cases + 2):
        case_id = rec_ws.cell(r, 1).value
        status = rec_ws.cell(r, 18).value
        issues = rec_ws.cell(r, 19).value
        excerpt = rec_ws.cell(r, 21).value
        assert case_id and str(case_id).startswith("LQ-"), f"Invalid case_id at row {r}: {case_id}"
        assert status in {"AUTO_VERIFIED", "NEEDS_HUMAN_REVIEW"}, f"Invalid status at row {r}: {status}"
        assert excerpt and len(str(excerpt)) > 10, f"Missing provenance excerpt at row {r}"
        if status == "AUTO_VERIFIED":
            for col in (10, 12, 15):
                val = rec_ws.cell(r, col).value
                assert isinstance(val, str) and val.startswith("="), f"Missing Excel formula at row {r} col {col}: {val}"
                formula_count += 1
            assert issues == "NONE", f"AUTO_VERIFIED row {case_id} should have NONE issues, got {issues}"
        else:
            assert issues and issues != "NONE", f"NEEDS_HUMAN_REVIEW row {case_id} missing issue codes"

    total_formula = rec_ws.cell(expected_cases + 2, 15).value
    assert isinstance(total_formula, str) and total_formula.startswith("=SUMIF"), f"Missing SUMIF total formula: {total_formula}"

    return {
        "verified": True,
        "xlsx_bytes": xlsx_path.stat().st_size,
        "sheets": wb.sheetnames,
        "rows_checked": expected_cases,
        "auto_verified": data["auto_verified_count"],
        "needs_human_review": data["needs_human_review_count"],
        "verified_spend_rmb": data["verified_spend_rmb"],
        "summary_formulas": len(summary_formulas),
        "verified_row_formulas": formula_count + 1,
    }


if __name__ == "__main__":
    root = Path(__file__).resolve().parent.parent
    res = verify(root / "outputs/lab_quote_reconciliation.xlsx", root / "outputs/reconciliation_result.json")
    print(json.dumps(res, ensure_ascii=False, indent=2))
