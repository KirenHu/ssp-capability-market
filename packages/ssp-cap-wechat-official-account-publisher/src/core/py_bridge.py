#!/usr/bin/env python3
import json
import os
import sys
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent / "skills" / "ai-office-wechat" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

from render_md import render_markdown, count_plain_chars
from cover_maker import make_cover
from wechat_client import WeChatClient, WeChatError, DEFAULT_API_BASE

def main():
    req = json.loads(sys.stdin.read())
    action = req.get("action")
    data_dir = Path(req["data_dir"]).resolve()

    def ensure_inside(rel_or_abs: str) -> Path:
        p = Path(rel_or_abs).resolve()
        if not p.is_relative_to(data_dir):
            raise PermissionError(f"E_SANDBOX_VIOLATION: path escapes data_dir: {rel_or_abs}")
        return p

    if action == "render_markdown":
        md_path = ensure_inside(req["markdown_path"])
        md_text = md_path.read_text(encoding="utf-8")
        html_out = render_markdown(md_text)
        out_html_path = ensure_inside(req.get("out_html_path") or str(data_dir / "rendered.html"))
        out_html_path.parent.mkdir(parents=True, exist_ok=True)
        out_html_path.write_text(html_out, encoding="utf-8")
        print(json.dumps({
            "ok": True,
            "html": html_out,
            "html_path": str(out_html_path.relative_to(data_dir)),
            "plain_chars": count_plain_chars(md_text),
        }, ensure_ascii=False))
        return

    if action == "make_cover":
        out_path = ensure_inside(req["cover_path"])
        res = make_cover(
            out_path=out_path,
            title=req.get("title") or "AI 办公效率",
            category=req.get("category") or "shizhan",
            account=req.get("account") or "企业能力中心",
            issue_label=req.get("issue_label") or "",
        )
        res["rel_path"] = str(out_path.relative_to(data_dir))
        print(json.dumps({"ok": True, "cover": res}, ensure_ascii=False))
        return

    appid = os.environ.get("WECHAT_APPID", "").strip()
    secret = os.environ.get("WECHAT_APPSECRET", "").strip()
    api_base = (req.get("api_base") or os.environ.get("WECHAT_API_BASE") or DEFAULT_API_BASE).strip()
    if not appid or not secret:
        print(json.dumps({"ok": False, "error": {"code": "E_NOT_CONFIGURED", "message": "WECHAT_APPID and WECHAT_APPSECRET are required."}}, ensure_ascii=False))
        sys.exit(1)

    client = WeChatClient(appid=appid, secret=secret, api_base=api_base, timeout=15)
    try:
        if action == "upload_cover":
            cover_path = ensure_inside(req["cover_path"])
            res = client.upload_cover(cover_path)
            print(json.dumps({"ok": True, "result": res}, ensure_ascii=False))
        elif action == "add_draft":
            article = req.get("article") or {
                "title": req.get("title") or "Untitled",
                "content": req.get("content_html") or "<p>Empty</p>",
                "thumb_media_id": req.get("thumb_media_id") or "",
            }
            res = client.add_draft(article)
            print(json.dumps({"ok": True, "result": res}, ensure_ascii=False))
        elif action == "submit_publish":
            res = client.submit_publish(req["draft_media_id"])
            print(json.dumps({"ok": True, "result": res}, ensure_ascii=False))
        else:
            raise ValueError(f"Unsupported action: {action}")
    except WeChatError as exc:
        print(json.dumps({
            "ok": False,
            "error": {"code": "E_WECHAT_API", "errcode": exc.errcode, "errmsg": exc.errmsg, "message": str(exc)},
        }, ensure_ascii=False))
        sys.exit(1)

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": {"code": "E_PYTHON_BRIDGE", "message": str(exc)}}, ensure_ascii=False))
        sys.exit(1)
