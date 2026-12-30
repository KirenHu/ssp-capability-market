from __future__ import annotations
import json
import sys
import valuation_skill as skill

def main():
    req = json.loads(sys.stdin.read())
    mode = req.get("mode")
    p = req.get("payload") or {}
    if mode == "ratios":
        res = skill.compute_ratios(p)
    elif mode == "dcf":
        res = skill.compute_dcf(p)
    elif mode == "comparable":
        res = skill.compute_comparable(
            ps_ttm=p.get("ps_ttm"), ps_1y=p.get("ps_1y"),
            pe_ttm=p.get("pe_ttm"), pe_1y=p.get("pe_1y"),
            pre_money=p.get("pre_money"), base_revenue=p.get("base_revenue"),
            base_net=p.get("base_net"), pe_assumption=bool(p.get("pe_assumption")),
        )
    elif mode == "irr":
        res = {"irr": skill.compute_irr(p.get("invest"), p.get("exit_value"), p.get("years"))}
    elif mode == "assumption_diff":
        res = skill.assumption_diff(p.get("material_assumptions") or {}, p.get("module_actual") or {})
    else:
        raise ValueError(f"Unsupported valuation mode: {mode}")
    print(json.dumps({"ok": True, "mode": mode, "result": res}, ensure_ascii=False, allow_nan=False))

if __name__ == "__main__":
    main()
