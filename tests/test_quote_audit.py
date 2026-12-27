"""Unit tests for deterministic lab procurement quote audit & Excel deliverables."""
from __future__ import annotations

import json
import sys
from pathlib import Path

from openpyxl import load_workbook

PROJECT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_DIR / "skills" / "lab-quote-audit" / "scripts"))
sys.path.insert(0, str(PROJECT_DIR / "scripts"))

from quote_audit import (
    audit_single_quote,
    normalize_unit,
    normalize_vat_rate,
    parse_lead_time_days,
    reconcile_quotes,
)
from verify_deliverable import verify


def test_unit_and_vat_normalization() -> None:
    assert normalize_unit("支") == "tube"
    assert normalize_unit("个") == "unit"
    assert normalize_unit("台") == "unit"
    assert normalize_unit("盒") == "box"
    assert normalize_unit("pair") == "pair"
    assert normalize_vat_rate("13%") == 0.13
    assert normalize_vat_rate(13) == 0.13
    assert normalize_vat_rate(0.06) == 0.06
    assert normalize_vat_rate("另议") is None
    assert parse_lead_time_days("现货次日发") == 1
    assert parse_lead_time_days("进口件排产周期4-6周") == 42
    assert parse_lead_time_days("unconfirmed pending restock") is None


def test_clean_and_edge_review_rules() -> None:
    seen: dict = {}
    q_clean = {
        "case_id": "LQ-T1",
        "category": "clean",
        "vendor_name": "EdgeCompute Hardware",
        "quote_date": "2026-12-24",
        "requested_item": "NVMe Enclosure",
        "requested_qty": 4,
        "requested_unit": "unit",
        "requested_urgency": "standard",
        "raw_message": "报价: 4个，单价 RMB 320.00/个，小计 1280.00元，13%专票税额 166.40元，顺丰包邮（运费0元），总价 RMB 1446.40，现货2天内发出。",
    }
    ext_clean = {
        "case_id": "LQ-T1",
        "currency": "RMB",
        "unit_qty": 4,
        "quoted_unit": "个",
        "unit_price_rmb": 320.0,
        "vat_rate": 0.13,
        "shipping_rmb": None,  # omitted by model, rescued cleanly from explicit 包邮 + arithmetic match
        "quoted_subtotal_rmb": 1280.0,
        "quoted_vat_rmb": 166.4,
        "quoted_total_rmb": 1446.4,
        "lead_time_note": "现货2天内发出",
    }
    res = audit_single_quote(q_clean, ext_clean, seen)
    assert res["status"] == "AUTO_VERIFIED"
    assert res["calc_total_rmb"] == 1446.4
    assert res["issues"] == []

    # Same vendor/item/date second time -> DUPLICATE_QUOTE
    res_dup = audit_single_quote({**q_clean, "case_id": "LQ-T2"}, ext_clean, seen)
    assert res_dup["status"] == "NEEDS_HUMAN_REVIEW"
    assert "DUPLICATE_QUOTE" in res_dup["issues"]

    # Freight collect must NEVER be silently treated as 0
    q_collect = {
        **q_clean,
        "case_id": "LQ-T3",
        "requested_item": "Ethanol",
        "raw_message": "未税单价 RMB 195/瓶，危化品运费到付待核重后实报实销",
        "requested_unit": "bottle",
    }
    res_collect = audit_single_quote(
        q_collect,
        {"case_id": "LQ-T3", "currency": "RMB", "unit_qty": 4, "quoted_unit": "bottle", "unit_price_rmb": 195.0, "vat_rate": None, "shipping_rmb": None},
        seen,
    )
    assert res_collect["status"] == "NEEDS_HUMAN_REVIEW"
    assert "MISSING_VAT_RATE" in res_collect["issues"]
    assert "MISSING_SHIPPING" in res_collect["issues"]


def test_unit_qty_math_currency_and_urgency_guards() -> None:
    seen: dict = {}
    q_math = {
        "case_id": "LQ-M1",
        "category": "arithmetic_error",
        "vendor_name": "MechaLab",
        "quote_date": "2026-12-23",
        "requested_item": "Driver Board",
        "requested_qty": 12,
        "requested_unit": "board",
        "requested_urgency": "standard",
        "raw_message": "12块，单价 RMB 380，手写小计 4860，税 631.8，免运费，总价 5491.8",
    }
    r_math = audit_single_quote(
        q_math,
        {"case_id": "LQ-M1", "currency": "RMB", "unit_qty": 12, "quoted_unit": "块", "unit_price_rmb": 380.0, "vat_rate": 0.13, "shipping_rmb": 0.0, "quoted_subtotal_rmb": 4860.0, "quoted_vat_rmb": 631.8, "quoted_total_rmb": 5491.8},
        seen,
    )
    assert r_math["status"] == "NEEDS_HUMAN_REVIEW"
    assert "ARITHMETIC_MISMATCH" in r_math["issues"]
    assert r_math["calc_total_rmb"] == 5152.8

    q_unit = {**q_math, "case_id": "LQ-U1", "requested_item": "Cuvette", "requested_qty": 6, "requested_unit": "piece", "raw_message": "6 pairs (2 pcs/pair)"}
    r_unit = audit_single_quote(q_unit, {"case_id": "LQ-U1", "currency": "RMB", "unit_qty": 6, "quoted_unit": "pair", "unit_price_rmb": 240.0, "vat_rate": 0.13, "shipping_rmb": 0.0}, seen)
    assert "UNIT_MISMATCH" in r_unit["issues"]

    q_urg = {**q_math, "case_id": "LQ-G1", "requested_item": "Hose", "requested_qty": 3, "requested_urgency": "urgent", "raw_message": "进口件排产4-6周，不支持加急"}
    r_urg = audit_single_quote(q_urg, {"case_id": "LQ-G1", "currency": "RMB", "unit_qty": 3, "quoted_unit": "board", "unit_price_rmb": 420.0, "vat_rate": 0.13, "shipping_rmb": 0.0, "lead_time_note": "4-6周"}, seen)
    assert "URGENCY_CONFLICT" in r_urg["issues"]


def test_end_to_end_reconcile_and_workbook_formulas(tmp_path: Path) -> None:
    quotes_path = PROJECT_DIR / "data" / "sample_quotes_20.json"
    quotes = json.loads(quotes_path.read_text(encoding="utf-8"))
    # Feed exact ground truth extraction + vendor arithmetic fields on LQ-09/10/11
    arithmetic_stated = {
        "LQ-09": {"quoted_subtotal_rmb": 4860.0, "quoted_vat_rmb": 631.8, "quoted_total_rmb": 5491.8},
        "LQ-10": {"quoted_subtotal_rmb": 1680.0, "quoted_vat_rmb": 436.8, "quoted_total_rmb": 2136.8},
        "LQ-11": {"quoted_subtotal_rmb": 1300.0, "quoted_vat_rmb": 78.0, "quoted_total_rmb": 1378.0},
    }
    clean_ext = [
        {
            "case_id": q["case_id"],
            "vendor_name": q["vendor_name"],
            "currency": "USD" if "USD" in q["raw_message"] and "Exchange rate not locked" in q["raw_message"] else "RMB",
            "unit_qty": q["ground_truth"]["unit_qty"],
            "quoted_unit": "盒" if q["case_id"] == "LQ-06" else ("pair" if q["case_id"] == "LQ-07" else q["requested_unit"]),
            "unit_price_rmb": q["ground_truth"]["unit_price_rmb"],
            "vat_rate": q["ground_truth"]["vat_rate"],
            "shipping_rmb": q["ground_truth"]["shipping_rmb"],
            "quoted_subtotal_rmb": arithmetic_stated.get(q["case_id"], {}).get("quoted_subtotal_rmb"),
            "quoted_vat_rmb": arithmetic_stated.get(q["case_id"], {}).get("quoted_vat_rmb"),
            "quoted_total_rmb": arithmetic_stated.get(q["case_id"], {}).get("quoted_total_rmb"),
            "lead_time_note": q["raw_message"][-30:],
        }
        for q in quotes
    ]
    ext_file = tmp_path / "ext.json"
    ext_file.write_text(json.dumps(clean_ext, ensure_ascii=False), encoding="utf-8")
    xlsx_file = tmp_path / "out.xlsx"
    json_file = tmp_path / "out.json"

    summary = reconcile_quotes(quotes_path, ext_file, xlsx_file, json_file)
    assert summary["total_cases"] == 20
    assert summary["auto_verified_count"] == 6
    assert summary["needs_human_review_count"] == 14

    v = verify(xlsx_file, json_file, expected_cases=20)
    assert v["verified"] is True
    wb = load_workbook(xlsx_file, data_only=False)
    assert str(wb["Summary"]["B2"].value).startswith("=COUNTA")
    assert str(wb["Reconciliation"]["O2"].value).startswith("=IF(")
