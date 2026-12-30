from __future__ import annotations
import json
import sys
from fee_attribution.engine import UnsupportedProductError, calc_fee, reconcile_all, summarize
from fee_attribution.infer import infer_commission_from_fills
from fee_attribution.models import TradeFill
from fee_attribution.parse_settlement import load_settlement_csv
from fee_attribution.report import rows_to_csv
from fee_attribution.schedules import get_schedule, schedule_from_overrides

def _build_sch(req):
    base = get_schedule(req.get("preset") or "default")
    cr = req.get("commission_rate")
    mc = req.get("min_commission")
    if cr is not None or mc is not None:
        return schedule_from_overrides(base, commission_rate=cr, min_commission=mc)
    return base

def main():
    req = json.loads(sys.stdin.read())
    action = req.get("action")
    try:
        if action == "calc":
            sch = _build_sch(req)
            fill = TradeFill(
                code=str(req["code"]),
                side=str(req["side"]),
                price=float(req["price"]),
                qty=float(req["qty"]),
                name=str(req.get("name") or ""),
            )
            b = calc_fee(fill, sch)
            print(json.dumps({"ok": True, "schedule": sch.name, "breakdown": b.to_dict()}, ensure_ascii=False))
            return 0
        if action == "audit":
            loaded = load_settlement_csv(req["settlement_csv"])
            sch = _build_sch(req)
            rows = reconcile_all(loaded.fills, sch)
            exported = None
            if req.get("export_path"):
                exported = str(rows_to_csv(rows, req["export_path"]))
            print(json.dumps({
                "ok": True,
                "schedule": sch.name,
                "warnings": loaded.warnings,
                "summary": summarize(rows),
                "rows": [r.to_dict() for r in rows],
                "export_path": exported,
            }, ensure_ascii=False))
            return 0
        if action == "infer":
            loaded = load_settlement_csv(req["settlement_csv"])
            res = infer_commission_from_fills(loaded.fills)
            print(json.dumps({
                "ok": True,
                "warnings": loaded.warnings,
                "inferred_commission_rate": res.inferred_commission_rate,
                "suggested_min_commission": res.suggested_min_commission,
                "sample_count": res.sample_count,
                "confidence": res.confidence,
                "message": res.message,
                "detail": res.detail,
            }, ensure_ascii=False))
            return 0
        raise ValueError(f"Unknown action: {action}")
    except UnsupportedProductError as e:
        print(json.dumps({"ok": False, "code": "E_UNSUPPORTED_PRODUCT", "error": str(e)}, ensure_ascii=False))
        return 2
    except Exception as e:
        print(json.dumps({"ok": False, "code": "E_FEE_ERROR", "error": str(e)}, ensure_ascii=False))
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
