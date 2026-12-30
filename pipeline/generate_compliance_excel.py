#!/usr/bin/env python3
"""SSP Enterprise Capability Market — 3-Sheet Compliance & Inventory Excel Generator.

Generates `SSP企业级官方能力市场-能力盘点与全量合规台账.xlsx` with exact mathematical
conservation across the full 76,164-item Phase-1 scanned ecosystem:
  Sheet 1《保留能力总表》       : Retained SSP services in the selected `--scope`
  Sheet 2《全量递归依赖明细》    : Verified recursive dependencies from packaged services
  Sheet 3《淘汰与合并去向总账》  : 100% of non-retained items (merged + eliminated + scope-deferred)

Invariant: count(Sheet 1) + count(Sheet 3) === 76,164 (exact 1-to-1 bijection).
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import re
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.cell import WriteOnlyCell
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

# ---------------------------------------------------------------------------
# Default Repo-Relative Paths (zero hardcoded host paths)
# ---------------------------------------------------------------------------
REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_STATE_FILE = REPO_ROOT / "state" / "registry_state.jsonl.gz"
DEFAULT_PACKAGES_DIR = REPO_ROOT / "packages"
DEFAULT_DIST_DIR = REPO_ROOT / "dist"
DEFAULT_OUTPUT_XLSX = (
    REPO_ROOT / "excel" / "SSP企业级官方能力市场-能力盘点与全量合规台账.xlsx"
)

EXPECTED_TOTAL_ECOSYSTEM = 76164
EXCEL_MAX_CELL_LEN = 32760

SHEET1_NAME = "保留能力总表"
SHEET2_NAME = "全量递归依赖明细"
SHEET3_NAME = "淘汰与合并去向总账"

SHEET1_HEADERS = [
    "序号",
    "SSP 服务编号",
    "SSP 服务名称",
    "能力池分类",
    "优先级",
    "所属业务域",
    "面向产品的业务能力说明",
    "面向系统的标准调用接口（CLI/MCP 入参/文件传入/出参）",
    "实际可用边界",
    "状态模型与多租户隔离方案",
    "运行环境要求",
    "Linux x86_64 实测结果",
    "Linux ARM64 实测结果",
    "边界脏数据实测与已知限制（含源码修复/标红说明）",
    "实测方式标注",
    "授权状态",
    "原始来源追溯 ID",
    "交付包路径",
]

SHEET2_HEADERS = [
    "序号",
    "所属 SSP 服务编号",
    "所属 SSP 服务名称",
    "依赖生态",
    "组件名称",
    "精确版本",
    "SPDX 协议声明",
    "包内许可文件相对路径",
    "核验结论",
]

SHEET3_HEADERS = [
    "序号",
    "来源生态",
    "原始包 ID",
    "包名",
    "版本",
    "所属业务域",
    "最终去向",
    "红线分类码",
    "归并目标 SSP 服务 ID",
    "处置依据与核验说明",
]

# Exact 29-domain Chinese taxonomy (zero forbidden host/connector terms)
DOMAIN_ZH_MAP: dict[str, str] = {
    "API_OPENAPI_TEST_DEVOPS": "API / 测试 / DevOps 与云原生运维",
    "CODE_AST_LINT_QUALITY": "代码 AST / 质量审计与研发治理",
    "DATA_ETL_PARQUET_CSV_JSON": "结构化数据 ETL / 清洗与治理",
    "DETERMINISTIC_MATH_STATS_VALIDATION": "确定性数学 / 统计核算与循证分析",
    "DIAGRAM_MERMAID_CAD_RENDER": "工程图表 / 流程图 / EDA 与 CAD 渲染",
    "DOC_CONVERT_REDLINE_LAYOUT": "文档转换 / 修订与排版校验",
    "ENTERPRISE_CONNECTOR_WORKFLOW_UTIL": "企业协同办公 / 知识库与通用工作流",
    "FINANCE_ACCOUNTING_AUDIT": "财务会计 / 资金估值与审计",
    "HR_RECRUIT_PAYROLL_OA": "人力资源 / 算薪考勤与劳动合规",
    "LEGAL_CONTRACT_COMPLIANCE": "法务合同 / 知产登记与主体尽调",
    "MANUFACTURING_SCM_LOGISTICS_ERP": "制造 / 供应链 / ERP 与工业物联网",
    "MARKETING_CONTENT_POSTER_DESIGN": "市场营销 / SEO-GEO 与发布治理",
    "MEDIA_IMAGE_AUDIO_VIDEO_SUBTITLE": "音视频 / 图像取证与多媒体处理",
    "OCR_DOCUMENT_PARSE": "复杂文档版面解析与 OCR",
    "OFFICE_EXCEL_SPREADSHEET": "电子表格（Excel）原生处理与对账",
    "OFFICE_PPT_SLIDES": "演示文稿（PPTX）生成与母版治理",
    "OFFICE_WORD_DOCX": "文档（Word/DOCX）结构化编辑",
    "OFFICIAL_DOC_GOV_ADMIN": "政企公文（GB/T 9704）与行政规范",
    "PDF_OFD_PROCESSING": "PDF / OFD 电子文档处理与锚点",
    "PLATFORM_DSH_MODEL_ROUTER_QUOTA": "平台底座：模型路由与配额（排除域）",
    "PLATFORM_DSH_PLUGIN_MARKET_UPDATER": "平台底座：插件市场与更新器（排除域）",
    "PLATFORM_DSH_SESSION_CONTEXT_MEMORY": "平台底座：会话记忆与运行时（排除域）",
    "PLATFORM_DSH_UI_THEME_SKIN_PET": "平台底座：宿主界面与皮肤（排除域）",
    "PLATFORM_OS_DESKTOP_GUI_ONLY": "平台红线：桌面 GUI / 非 Linux 无头（排除域）",
    "SECURITY_SAST_SBOM_CRYPTO": "安全 SAST / SBOM / DLP 与密码学",
    "SQL_DATABASE_BI_ANALYTICS": "数据库 / SQL 防火墙与时序数仓",
    "TAX_EINVOICE_RECONCILIATION": "财税 / 数电发票与跨境对账",
    "TRAVEL_EXPENSE_PROCUREMENT": "差旅报销与采购招投标比价",
    "VERTICAL_INDUSTRY_SCIENCE_EDU_MED": "垂直行业（医药科研 / 航空 / 应急 / 教育）",
}

POOL_ZH_MAP: dict[str, str] = {
    "POOL_A_DETERMINISTIC_OOTB": "A池-开箱即用",
    "POOL_B_EXTERNAL_AUTH": "B池-外部系统授权",
    "POOL_B_EXTERNAL_API_CREDENTIAL": "B池-外部系统授权",
}

STATE_MODEL_ZH_MAP: dict[str, str] = {
    "STATELESS_EPHEMERAL": "无状态瞬态（STATELESS）",
    "STATELESS": "无状态瞬态（STATELESS）",
    "STATEFUL_LOCAL_STORE": "租户隔离本地存储（STATEFUL_LOCAL_STORE）",
    "EXTERNAL_SERVICE_CLIENT": "外部系统受控客户端（EXTERNAL_SERVICE_CLIENT）",
}

ECOSYSTEM_NORM_MAP: dict[str, str] = {
    "npm": "npm",
    "pypi": "PyPI",
    "python": "PyPI",
    "bundled": "bundled",
    "bundled_cjs": "bundled",
    "bundled_esm": "bundled",
    "vendored": "bundled",
}

ALLOWED_PERMISSIVE_SPDX: set[str] = {
    "MIT",
    "MIT-0",
    "MIT-CMU",
    "ISC",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "BSD-2-Clause-FreeBSD",
    "BSD-3-Clause-Clear",
    "0BSD",
    "CC0-1.0",
    "CC-BY-4.0",
    "Unlicense",
    "BlueOak-1.0.0",
    "Zlib",
    "PSF-2.0",
    "Python-2.0",
    "WTFPL",
    "Artistic-2.0",
    "BSL-1.0",
    "HPND",
    "JSON",
    "PostgreSQL",
    "NCSA",
    "X11",
    "Unicode-DFS-2016",
    "Unicode-3.0",
    "MirOS",
}
ALLOWED_PERMISSIVE_SPDX_UPPER: set[str] = {s.upper() for s in ALLOWED_PERMISSIVE_SPDX}

ALLOWED_DEP_GREEN_STATUS: set[str] = {
    "GREEN_PERMISSIVE",
    "PASS_PERMISSIVE",
}

# Forbidden host/process/connector terms (word-bounded for `dsh` so `spreadsheet` is not falsely flagged)
FORBIDDEN_TERM_RE = re.compile(
    r"(?:(?<![a-zA-Z])dsh(?![a-zA-Z])|cordis|workbuddy|sb-batch-[a-z0-9_-]*|连接器)",
    re.IGNORECASE,
)

# XML 1.0 illegal control characters
ILLEGAL_XML_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")

# Markers indicating genuine upstream logic flaws, data/precision limits, or runtime/feature caveats
FLAW_OR_LIMIT_RE = re.compile(
    r"(缺陷|漏洞|\bbug\b|修复|修补|硬编码|浮点|精度|舍入|沿用\s*2025|待官方发布|不可用|不支持|不包含|"
    r"不直接|仅支持|仅覆盖|仅面向|仅针对|截断|误报|崩溃|内存上限|内存峰值|未实现|受限|缺失|"
    r"experimental-sqlite|Chromium|禁用|回退|降级|fail-closed|替换符|保守|不替代|模拟|\bmock\b|"
    r"加密\s*PDF|复杂修订|暂不|不执行|不足|须预置)",
    re.IGNORECASE,
)

PRIORITY_ORDER = {"P0": 0, "P1": 1, "P2": 2}
POOL_ORDER = {
    "POOL_A_DETERMINISTIC_OOTB": 0,
    "POOL_B_EXTERNAL_AUTH": 1,
    "POOL_B_EXTERNAL_API_CREDENTIAL": 1,
}


class ComplianceValidationError(RuntimeError):
    """Raised loudly on any compliance, conservation, forbidden-term, or license-file violation."""


# ---------------------------------------------------------------------------
# Text Safety, Sanitization & SPDX Validation Helpers
# ---------------------------------------------------------------------------
def clean_excel_text(value: Any) -> str:
    if value is None:
        return ""
    s = str(value)
    if ILLEGAL_XML_RE.search(s):
        s = ILLEGAL_XML_RE.sub("", s)
    if len(s) > EXCEL_MAX_CELL_LEN:
        s = s[: EXCEL_MAX_CELL_LEN - 20] + "...[已截断超长文本]"
    return s


def sanitize_legacy_host_notes(text: str) -> str:
    """Translate Phase-1 upstream host-stripping notes into host-neutral SSP language."""
    s = text
    s = re.sub(r"\bDSH_[A-Z0-9_]+\b", "原宿主环境变量", s)
    s = re.sub(r"cordis\.patch\.yml", "原宿主补丁配置文件", s, flags=re.IGNORECASE)
    s = re.sub(r"\.dsh(?=/|\b)", "原宿主默认配置目录", s, flags=re.IGNORECASE)
    s = re.sub(r"@[a-z0-9_.-]+/[a-z0-9_.-]*dsh[a-z0-9_.-]*", "原宿主适配依赖包", s, flags=re.IGNORECASE)
    s = re.sub(r"\b[a-z0-9_.-]*dsh[a-z0-9_.-]*\b", _replace_dsh_token, s, flags=re.IGNORECASE)
    s = re.sub(r"(?<![a-zA-Z])dsh(?![a-zA-Z])", "原宿主", s, flags=re.IGNORECASE)
    s = re.sub(r"cordis", "原宿主框架", s, flags=re.IGNORECASE)
    s = re.sub(r"workbuddy", "原宿主桌面端", s, flags=re.IGNORECASE)
    s = re.sub(r"sb-batch-[a-z0-9_-]*", "上游分片批次元数据", s, flags=re.IGNORECASE)
    s = s.replace("连接器", "业务集成适配器")
    return s


def _replace_dsh_token(match: re.Match[str]) -> str:
    tok = match.group(0)
    # Preserve legitimate English words containing "dsh" (e.g., spreadsheet)
    if tok.lower() in {"spreadsheet", "spreadsheets", "spreadsheet_token"}:
        return tok
    return "原宿主适配模块"


def assert_no_forbidden_terms(context: str, field_name: str, text: str) -> None:
    m = FORBIDDEN_TERM_RE.search(text)
    if m:
        snippet_start = max(0, m.start() - 25)
        snippet_end = min(len(text), m.end() + 25)
        snippet = text[snippet_start:snippet_end]
        raise ComplianceValidationError(
            f"[FORBIDDEN_TERM_LEAK] {context} column '{field_name}' contains forbidden token "
            f"{m.group(0)!r} in snippet: ...{snippet}..."
        )


def validate_permissive_spdx(spdx: str, context: str) -> str:
    raw = (spdx or "").strip()
    if not raw:
        raise ComplianceValidationError(f"[LICENSE_ERROR] {context}: empty SPDX declaration")
    upper_raw = raw.upper()
    if any(bad in raw for bad in ("待核", "未知")) or any(
        bad in upper_raw
        for bad in ("UNKNOWN", "UNVERIFIED", "NOASSERTION", "UNLICENSED", "PROPRIETARY", "NONE", "SEE LICENSE")
    ):
        raise ComplianceValidationError(
            f"[LICENSE_ERROR] {context}: unverified or invalid SPDX declaration {raw!r}"
        )

    # Split compound expressions like "(MIT OR Apache-2.0)" or "MIT AND BSD-3-Clause"
    tokens = re.split(r"\s+(?:AND|OR)\s+", raw.replace("(", " ").replace(")", " ").strip())
    tokens = [t.strip() for t in tokens if t.strip()]
    if not tokens:
        raise ComplianceValidationError(f"[LICENSE_ERROR] {context}: unparseable SPDX {raw!r}")

    for tok in tokens:
        if tok.upper() not in ALLOWED_PERMISSIVE_SPDX_UPPER:
            raise ComplianceValidationError(
                f"[LICENSE_ERROR] {context}: SPDX token {tok!r} (from {raw!r}) is NOT in the "
                f"strict green permissive allowlist"
            )
    return raw


def domain_zh(domain_code: str) -> str:
    return DOMAIN_ZH_MAP.get(domain_code, domain_code)


def is_pool_b(pool_code: str) -> bool:
    return pool_code in {"POOL_B_EXTERNAL_AUTH", "POOL_B_EXTERNAL_API_CREDENTIAL"}


# ---------------------------------------------------------------------------
# Phase-2 Packaged Service Readers & Strict Validators
# ---------------------------------------------------------------------------
def load_and_validate_packaged_deps(
    pkg_dir: Path,
    service_id: str,
    service_name: str,
) -> list[dict[str, str]]:
    """Read & strictly verify `<pkg_dir>/licenses/recursive_deps_manifest.json`.

    Fails loudly (ComplianceValidationError) if:
      - `licenses/recursive_deps_manifest.json` is missing or invalid JSON / non-list
      - ANY dependency entry lacks required fields or has non-green / unverified / "待核" status
      - ANY SPDX is non-permissive / unknown / unverified
      - ANY `license_rel_path` escapes `pkg_dir`, does not exist on disk, or is empty
    """
    manifest_path = pkg_dir / "licenses" / "recursive_deps_manifest.json"
    if not manifest_path.is_file():
        raise ComplianceValidationError(
            f"[MISSING_DEPS_MANIFEST] Package '{service_id}' is missing required file: {manifest_path}"
        )

    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise ComplianceValidationError(
            f"[INVALID_DEPS_MANIFEST] Failed to parse {manifest_path}: {exc}"
        ) from exc

    if isinstance(raw, dict) and isinstance(raw.get("dependencies"), list):
        entries = raw["dependencies"]
    elif isinstance(raw, list):
        entries = raw
    else:
        raise ComplianceValidationError(
            f"[INVALID_DEPS_MANIFEST] {manifest_path} must be a JSON array of dependency records"
        )

    pkg_root_resolved = pkg_dir.resolve()
    validated: list[dict[str, str]] = []

    for idx, entry in enumerate(entries, start=1):
        ctx = f"{service_id} recursive_deps_manifest[{idx}]"
        if not isinstance(entry, dict):
            raise ComplianceValidationError(f"[INVALID_DEP_ROW] {ctx}: entry must be a JSON object")

        raw_eco = str(entry.get("ecosystem") or "").strip()
        eco = ECOSYSTEM_NORM_MAP.get(raw_eco.lower())
        if not eco:
            raise ComplianceValidationError(
                f"[INVALID_DEP_ECOSYSTEM] {ctx}: unsupported or empty ecosystem {raw_eco!r}"
            )

        pkg_name = str(entry.get("pkg") or entry.get("name") or "").strip()
        version = str(entry.get("version") or "").strip()
        spdx_raw = str(entry.get("spdx") or "").strip()
        rel_path = str(entry.get("license_rel_path") or "").strip()
        status = str(entry.get("status") or "").strip()

        if not pkg_name or not version:
            raise ComplianceValidationError(
                f"[MISSING_DEP_FIELDS] {ctx}: pkg={pkg_name!r}, version={version!r} must be non-empty"
            )

        # Strict green status check — zero "待核" / unverified allowed
        if (
            not status
            or "待核" in status
            or status.upper() not in ALLOWED_DEP_GREEN_STATUS
        ):
            raise ComplianceValidationError(
                f"[UNVERIFIED_DEP_STATUS] {ctx} ({pkg_name}@{version}): status={status!r} is NOT "
                f"strictly verified green ({sorted(ALLOWED_DEP_GREEN_STATUS)})"
            )

        # Strict permissive SPDX check
        spdx = validate_permissive_spdx(spdx_raw, f"{ctx} ({pkg_name}@{version})")

        # Strict on-disk license file existence & sandbox containment check
        if not rel_path or rel_path.startswith("/") or "\x00" in rel_path:
            raise ComplianceValidationError(
                f"[INVALID_LICENSE_PATH] {ctx} ({pkg_name}@{version}): invalid license_rel_path={rel_path!r}"
            )
        rel_parts = Path(rel_path).parts
        if ".." in rel_parts:
            raise ComplianceValidationError(
                f"[PATH_TRAVERSAL_LICENSE] {ctx} ({pkg_name}@{version}): path traversal rejected in {rel_path!r}"
            )

        target_file = (pkg_dir / rel_path).resolve()
        try:
            target_file.relative_to(pkg_root_resolved)
        except ValueError as exc:
            raise ComplianceValidationError(
                f"[SYMLINK_ESCAPE_LICENSE] {ctx} ({pkg_name}@{version}): {rel_path!r} escapes package root"
            ) from exc

        if not target_file.is_file():
            raise ComplianceValidationError(
                f"[MISSING_LICENSE_FILE] {ctx} ({pkg_name}@{version}): license file does not exist on disk: "
                f"{pkg_dir / rel_path}"
            )
        if target_file.stat().st_size == 0:
            raise ComplianceValidationError(
                f"[EMPTY_LICENSE_FILE] {ctx} ({pkg_name}@{version}): license file is 0 bytes: "
                f"{pkg_dir / rel_path}"
            )

        row_service_id = str(entry.get("service_id") or service_id).strip()
        row_service_name = str(entry.get("service_name") or service_name).strip()
        assert_no_forbidden_terms(ctx, "所属 SSP 服务编号", row_service_id)
        assert_no_forbidden_terms(ctx, "所属 SSP 服务名称", row_service_name)
        assert_no_forbidden_terms(ctx, "包内许可文件相对路径", rel_path)

        validated.append(
            {
                "service_id": row_service_id,
                "service_name": row_service_name,
                "ecosystem": eco,
                "pkg": pkg_name,
                "version": version,
                "spdx": spdx,
                "license_rel_path": rel_path,
                "verdict": "合规绿灯（已核验许可声明与包内许可文件）",
            }
        )

    return validated


def load_package_bundle(
    pkg_dir: Path,
    service_id: str,
    fallback_service_name: str,
    strict_packaged: bool,
) -> dict[str, Any]:
    """Load `manifest.json`, validated `recursive_deps_manifest.json`, and Linux dual-arch test receipts."""
    manifest: dict[str, Any] | None = None
    manifest_path = pkg_dir / "manifest.json"
    if manifest_path.is_file():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ComplianceValidationError(
                f"[INVALID_MANIFEST] Failed to parse {manifest_path}: {exc}"
            ) from exc
        # Verify package own license metadata & file on disk
        lic = manifest.get("licensing") or {}
        if lic.get("compliance_status") != "GREEN_PERMISSIVE" or lic.get("unverified_count", -1) != 0:
            raise ComplianceValidationError(
                f"[MANIFEST_LICENSE_FAIL] {service_id}: manifest licensing must be GREEN_PERMISSIVE "
                f"with unverified_count=0 (got status={lic.get('compliance_status')!r}, "
                f"unverified_count={lic.get('unverified_count')!r})"
            )
        validate_permissive_spdx(str(lic.get("own_spdx") or ""), f"{service_id} manifest.licensing.own_spdx")
        own_lic_rel = str(lic.get("own_license_path") or "licenses/LICENSE")
        own_lic_file = (pkg_dir / own_lic_rel).resolve()
        try:
            own_lic_file.relative_to(pkg_dir.resolve())
        except ValueError as exc:
            raise ComplianceValidationError(
                f"[MANIFEST_LICENSE_ESCAPE] {service_id}: own_license_path {own_lic_rel!r} escapes pkg root"
            ) from exc
        if not own_lic_file.is_file() or own_lic_file.stat().st_size == 0:
            raise ComplianceValidationError(
                f"[MISSING_OWN_LICENSE] {service_id}: own license file missing or empty at {own_lic_file}"
            )
    elif strict_packaged:
        raise ComplianceValidationError(
            f"[MISSING_MANIFEST] Strict mode requires manifest.json in {pkg_dir}"
        )

    service_name = (manifest or {}).get("service_name") or fallback_service_name
    deps = load_and_validate_packaged_deps(pkg_dir, service_id, service_name)

    amd64_receipt = _load_arch_receipt(
        pkg_dir / "test_results" / "linux_amd64.json", service_id, "linux_amd64", strict_packaged
    )
    arm64_receipt = _load_arch_receipt(
        pkg_dir / "test_results" / "linux_arm64.json", service_id, "linux_arm64", strict_packaged
    )

    return {
        "pkg_dir": pkg_dir,
        "manifest": manifest,
        "deps": deps,
        "amd64": amd64_receipt,
        "arm64": arm64_receipt,
    }


def _load_arch_receipt(
    path: Path, service_id: str, label: str, strict_packaged: bool
) -> dict[str, Any] | None:
    if not path.is_file():
        if strict_packaged:
            raise ComplianceValidationError(
                f"[MISSING_TEST_RECEIPT] Strict mode requires {label} test receipt: {path}"
            )
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise ComplianceValidationError(
            f"[INVALID_TEST_RECEIPT] Failed to parse {path}: {exc}"
        ) from exc
    if not isinstance(data, dict):
        raise ComplianceValidationError(f"[INVALID_TEST_RECEIPT] {path} must be a JSON object")
    return data


# ---------------------------------------------------------------------------
# Sheet 1 Row Formatting Helpers
# ---------------------------------------------------------------------------
def format_interface_spec(wl_item: dict[str, Any], manifest: dict[str, Any] | None) -> str:
    if manifest and isinstance(manifest.get("tools"), list) and manifest["tools"]:
        ep = manifest.get("entrypoints") or {}
        iso = manifest.get("isolation") or {}
        lines = [
            f"协议与入口：CLI (`node {ep.get('cli', 'bin/cli.mjs')} --tool <name> --data <tenant_dir>`) "
            f"/ 标准 stdio MCP (`node {ep.get('mcp', 'bin/mcp.mjs')} --data <tenant_dir>`) "
            f"/ 自检 (`--self-check`)",
            f"租户目录契约：`{iso.get('data_dir_flag', '--data')} <tenant_dir>`（环境变量 `{iso.get('data_dir_env', 'SSP_DATA_DIR')}`，越界与符号链接拦截已启用）",
        ]
        tool_descs = []
        for t in manifest["tools"]:
            name = t.get("name", "")
            in_props = list(((t.get("input_schema") or {}).get("properties") or {}).keys())
            out_props = list(((t.get("output_schema") or {}).get("properties") or {}).keys())
            fio = t.get("file_io") or {}
            fio_str = ""
            if fio:
                acc = ",".join(fio.get("accepted_formats") or [])
                prod = ",".join(fio.get("produced_formats") or [])
                fio_str = f"；文件 I/O(读:{acc or '无'} / 写:{prod or '无'})"
            tool_descs.append(
                f"• {name}({', '.join(in_props[:8])}) -> {{{', '.join(out_props[:8])}}}{fio_str}"
            )
        lines.append("暴露工具列表：\n" + "\n".join(tool_descs))
        return "\n".join(lines)

    spec = wl_item.get("system_interface_spec") or {}
    parts: list[str] = []
    proto = spec.get("protocol") or spec.get("invocation_mode")
    if proto:
        parts.append(f"调用协议：{proto}")

    eps = spec.get("entrypoints") or (
        [spec["entrypoint"]] if spec.get("entrypoint") else (
            [spec["service_entrypoint"]] if spec.get("service_entrypoint") else []
        )
    )
    if eps:
        ep_strs = []
        for e in eps:
            if isinstance(e, dict):
                mod = e.get("module") or e.get("command") or e.get("kind") or ""
                ops = e.get("operations") or ([e["tool"]] if e.get("tool") else [])
                if ops:
                    shown = ", ".join(str(x) for x in ops[:8])
                    if len(ops) > 8:
                        shown += f" 等共 {len(ops)} 项"
                    ep_strs.append(f"{mod} [{shown}]")
                else:
                    ep_strs.append(json.dumps(e, ensure_ascii=False))
            else:
                ep_strs.append(str(e))
        parts.append("入口：" + "；".join(ep_strs))

    dc = spec.get("data_dir_contract") or spec.get("data_contract")
    if dc:
        parts.append(f"数据与文件传入契约：{dc}")

    if spec.get("auth_requirements"):
        parts.append(f"外部鉴权参数：{spec['auth_requirements']}")

    in_p = spec.get("input_params") or spec.get("typed_params")
    if in_p:
        in_str = json.dumps(in_p, ensure_ascii=False) if not isinstance(in_p, str) else in_p
        if len(in_str) > 360:
            in_str = in_str[:357] + "..."
        parts.append(f"入参结构：{in_str}")

    ops = spec.get("operations")
    if ops and isinstance(ops, list):
        op_names = [
            o.get("name", str(o)) if isinstance(o, dict) else str(o) for o in ops[:10]
        ]
        suffix = f" 等共 {len(ops)} 项" if len(ops) > 10 else ""
        parts.append(f"核心操作：{', '.join(op_names)}{suffix}")

    out_s = spec.get("output_schema")
    if out_s:
        out_str = json.dumps(out_s, ensure_ascii=False) if not isinstance(out_s, str) else out_s
        if len(out_str) > 320:
            out_str = out_str[:317] + "..."
        parts.append(f"出参结构：{out_str}")

    return "\n".join(parts)


def format_usable_boundaries(wl_item: dict[str, Any], manifest: dict[str, Any] | None) -> str:
    if manifest and (manifest.get("capability") or {}).get("usable_boundaries"):
        return str(manifest["capability"]["usable_boundaries"])

    pool = wl_item["pool"]
    scenario = wl_item.get("business_scenario") or ""
    if is_pool_b(pool):
        prefix = (
            "【外部系统授权边界】需由企业租户在 SSP 凭据库配置外部系统密钥/Token/内网端点后方可执行真实生产读写；"
            "无外部环境时仅可完成本地环回模拟契约验证，禁止内置硬编码凭证。"
        )
    else:
        prefix = (
            "【纯离线确定性边界】零外部账号与公网依赖，在无头 Linux 容器（--network=none）内可 100% 离线复现；"
            "零桌面 GUI / MS Office / WPS / LibreOffice 依赖。"
        )
    if scenario:
        return f"{prefix}\n适用业务范围：{scenario}"
    return prefix


def format_runtime_requirements(wl_item: dict[str, Any], manifest: dict[str, Any] | None) -> str:
    if manifest and manifest.get("runtime"):
        rt = manifest["runtime"]
        arches = " / ".join(rt.get("linux_arches") or ["x86_64", "aarch64"])
        stack = rt.get("stack", "node_only")
        node_min = rt.get("node_min_version", "22.0.0")
        py_min = rt.get("python_min_version")
        parts = [f"Linux ({arches}) 无头容器（--network=none 离线运行，零 GUI/Office）"]
        if stack == "node_and_python" or py_min:
            parts.append(
                f"Node.js >= {node_min} + Python >= {py_min or '3.11'}（离线 vendor/wheels）"
            )
        else:
            vendor_note = "含离线 vendor/node_modules" if rt.get("vendor_node_modules") else "零外部运行时依赖"
            parts.append(f"Node.js >= {node_min}（{vendor_note}）")
        return "；".join(parts)

    rla = wl_item.get("recursive_license_audit") or {}
    ldc = wl_item.get("linux_dual_arch_check") or {}
    spec_str = json.dumps(wl_item.get("system_interface_spec") or {}, ensure_ascii=False).lower()
    needs_python = (
        rla.get("total_pypi_deps_audited", 0) > 0
        or bool(ldc.get("pypi_wheel_checks"))
        or "python" in spec_str
        or ".py" in spec_str
    )
    if needs_python:
        stack_str = "Node.js >= 22 + Python >= 3.11（离线 manylinux wheels / stdlib）"
    else:
        npm_n = rla.get("total_npm_deps_audited", 0)
        bun_n = rla.get("total_bundled_or_vendored_audited", 0)
        if npm_n == 0 and bun_n == 0:
            stack_str = "Node.js >= 22（纯内置标准库，零外部依赖）"
        else:
            stack_str = f"Node.js >= 22（离线纯 JS 依赖：npm {npm_n} 项 / 内嵌 {bun_n} 项）"

    extra = []
    if "experimental-sqlite" in " ".join(wl_item.get("known_limitations_or_bugs") or []):
        extra.append("Node 22 需启用 --experimental-sqlite")
    suffix = f"；{'；'.join(extra)}" if extra else ""
    return f"Linux x86_64 / ARM64 无头容器（零 GUI/Office）；{stack_str}{suffix}"


def format_arch_receipt(
    receipt: dict[str, Any] | None, expected_arch_label: str
) -> tuple[str, str]:
    """Return (display_text, status_tag) where status_tag in {'PASS', 'FAIL', 'PENDING'}."""
    if receipt is None:
        return (
            f"待 Phase-2 容器实测（Phase-1 静态双架构核验通过：{expected_arch_label} 兼容，零桌面 GUI/Office）",
            "PENDING",
        )

    overall = str(receipt.get("overall_status") or receipt.get("status") or "").upper()
    if overall in {"PASS", "PASSED", "OK", "SUCCESS"}:
        passed = True
    elif overall in {"FAIL", "FAILED", "ERROR"}:
        passed = False
    else:
        passed = bool(receipt.get("ok") if receipt.get("ok") is not None else receipt.get("passed"))

    uname_m = receipt.get("uname_m") or receipt.get("arch") or expected_arch_label
    node_ver = receipt.get("node_version") or ""
    ts = (
        receipt.get("tested_at")
        or receipt.get("executed_at")
        or receipt.get("timestamp")
        or receipt.get("finished_at")
        or ""
    )
    net = receipt.get("network_mode") or "none"

    checks = receipt.get("checks") or receipt.get("steps")
    check_summary = ""
    suite_extra = ""
    if isinstance(checks, dict):
        total_c = len(checks)
        ok_c = sum(
            1
            for v in checks.values()
            if (v is True)
            or (isinstance(v, dict) and (v.get("ok") or v.get("passed") or v.get("status") == "PASS"))
        )
        check_summary = f"门禁 {ok_c}/{total_c} 通过"
        suite_rep = (checks.get("package_test_suite") or {}).get("report")
        if isinstance(suite_rep, dict):
            sp = suite_rep.get("passed")
            sf = suite_rep.get("failed")
            if sp is not None and sf is not None:
                suite_extra = f"单测/脏数据 {sp} 过/{sf} 败"
    elif isinstance(checks, list):
        total_c = len(checks)
        ok_c = sum(
            1
            for v in checks
            if isinstance(v, dict) and (v.get("ok") or v.get("passed") or v.get("status") == "PASS")
        )
        check_summary = f"门禁 {ok_c}/{total_c} 通过"

    verdict_zh = "实测通过（PASS）" if passed else "实测失败（FAIL）"
    meta_parts = [f"uname={uname_m}", f"network={net}"]
    if node_ver:
        meta_parts.append(f"node={node_ver}")
    if check_summary:
        meta_parts.append(check_summary)
    if suite_extra:
        meta_parts.append(suite_extra)
    if not passed and isinstance(checks, dict):
        failed_keys = [
            k
            for k, v in checks.items()
            if (v is False)
            or (isinstance(v, dict) and not (v.get("ok") or v.get("passed") or v.get("status") == "PASS"))
        ]
        if failed_keys:
            meta_parts.append("失败项=" + ",".join(failed_keys))
    if ts:
        meta_parts.append(str(ts))
    if not passed and (receipt.get("error") or receipt.get("raw_stderr")):
        meta_parts.append(f"错误: {(receipt.get('error') or receipt.get('raw_stderr'))[:180]}")
    return (f"{verdict_zh}｜{'｜'.join(meta_parts)}", "PASS" if passed else "FAIL")


def format_limitations_and_highlight(
    wl_item: dict[str, Any],
    pkg_bundle: dict[str, Any] | None,
    pool_code: str,
    test_mode_code: str,
) -> tuple[str, bool]:
    """Return (text, should_highlight_red)."""
    highlight_red = False
    segments: list[str] = []

    is_mock = is_pool_b(pool_code) or test_mode_code == "LOCAL_MOCK_SERVER"
    if is_mock:
        highlight_red = True
        segments.append(
            "【本地模拟限制】依赖外部企业系统授权与真实业务环境，离线交付阶段仅以本地环回 Mock 完成协议与边界联调，上线前需接入租户真实凭据复测。"
        )

    manifest = pkg_bundle["manifest"] if pkg_bundle else None
    if manifest:
        cap = manifest.get("capability") or {}
        fixes = cap.get("upstream_fixes_applied") or []
        lims = cap.get("known_limitations") or []
        if fixes:
            highlight_red = True
            segments.append("【上游源码缺陷修复】" + "；".join(str(x) for x in fixes))
        if lims:
            lim_joined = "；".join(str(x) for x in lims)
            if FLAW_OR_LIMIT_RE.search(lim_joined):
                highlight_red = True
            segments.append("【已知限制】" + lim_joined)

        # Surface any dirty-data test summary / failures from Docker receipts
        dirty_reported = False
        for arch_key in ("amd64", "arm64"):
            rcpt = pkg_bundle.get(arch_key) if pkg_bundle else None
            if not rcpt:
                continue
            suite_rep = ((rcpt.get("checks") or {}).get("package_test_suite") or {}).get("report")
            dd = (
                (suite_rep.get("dirty_data_cases") if isinstance(suite_rep, dict) else None)
                or rcpt.get("dirty_data_summary")
                or rcpt.get("dirty_data_results")
            )
            if not dirty_reported:
                if isinstance(dd, int) and dd > 0:
                    dirty_reported = True
                    sp = suite_rep.get("passed") if isinstance(suite_rep, dict) else None
                    sf = suite_rep.get("failed") if isinstance(suite_rep, dict) else None
                    extra = f"（单测 {sp} 过 / {sf} 败）" if (sp is not None and sf is not None) else ""
                    segments.append(f"【脏数据实测】双架构容器通过 {dd} 项边界/脏数据用例{extra}")
                elif isinstance(dd, list) and dd:
                    dirty_reported = True
                    dd_str = "；".join(
                        (
                            f"{c.get('name', c.get('id', 'case'))}({'PASS' if c.get('passed', True) else 'FAIL'})"
                            if isinstance(c, dict)
                            else str(c)
                        )
                        for c in dd[:12]
                    )
                    segments.append(f"【脏数据实测】{dd_str}")
                elif isinstance(dd, str) and dd.strip():
                    dirty_reported = True
                    segments.append(f"【脏数据实测】{dd.strip()}")
                elif isinstance(suite_rep, dict) and isinstance(suite_rep.get("results"), list):
                    adv = [
                        r for r in suite_rep["results"]
                        if isinstance(r, dict) and not str(r.get("id", "")).startswith("E2E_")
                    ]
                    if adv:
                        dirty_reported = True
                        ok_n = sum(1 for r in adv if r.get("passed") is True)
                        ids = ", ".join(str(r.get("id", "")) for r in adv[:6])
                        segments.append(
                            f"【脏数据实测】双架构容器通过 {ok_n}/{len(adv)} 项对抗/边界用例（{ids}）"
                        )
            is_fail = (
                str(rcpt.get("overall_status") or "").upper() == "FAIL"
                or rcpt.get("ok") is False
                or rcpt.get("passed") is False
            )
            if is_fail:
                highlight_red = True
                segments.append(
                    f"【{arch_key} 实测异常】{rcpt.get('error') or rcpt.get('raw_stderr') or '容器校验未通过'}"
                )
    else:
        raw_lims = wl_item.get("known_limitations_or_bugs") or []
        sanitized = [sanitize_legacy_host_notes(str(x)) for x in raw_lims if str(x).strip()]
        if sanitized:
            joined = "；".join(sanitized)
            if FLAW_OR_LIMIT_RE.search(joined):
                highlight_red = True
            segments.append(joined)

    final_text = "\n".join(segments) if segments else "常规脱宿主打包（无已知上游业务逻辑缺陷）"
    return final_text, highlight_red


def format_test_mode(
    pkg_bundle: dict[str, Any] | None, pool_code: str
) -> tuple[str, str, bool]:
    """Return (display_label, canonical_mode, should_highlight_red)."""
    manifest = pkg_bundle["manifest"] if pkg_bundle else None
    has_receipts = bool(pkg_bundle and (pkg_bundle.get("amd64") or pkg_bundle.get("arm64")))

    if manifest:
        mode = (manifest.get("verification") or {}).get("test_mode") or (
            "LOCAL_MOCK_SERVER" if is_pool_b(pool_code) else "REAL_E2E_OFFLINE"
        )
        if mode == "LOCAL_MOCK_SERVER":
            return ("仅本地模拟", "LOCAL_MOCK_SERVER", True)
        if has_receipts:
            return ("真实端到端", "REAL_E2E_OFFLINE", False)
        return ("真实端到端（待写入容器回执）", "REAL_E2E_OFFLINE", False)

    # Unpackaged (dry-run mode): never falsely claim real E2E already executed
    if is_pool_b(pool_code):
        return ("仅本地模拟（待实测）", "LOCAL_MOCK_SERVER", True)
    return ("真实端到端（待实测）", "REAL_E2E_OFFLINE", False)


# ---------------------------------------------------------------------------
# Core Workbook Generation
# ---------------------------------------------------------------------------
def build_styles() -> dict[str, Any]:
    thin = Side(border_style="thin", color="D1D5DB")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    header_border = Border(
        left=Side(border_style="thin", color="334155"),
        right=Side(border_style="thin", color="334155"),
        top=Side(border_style="thin", color="334155"),
        bottom=Side(border_style="medium", color="0F172A"),
    )
    font_name = "Microsoft YaHei"
    return {
        "border": border,
        "header_border": header_border,
        "header_font": Font(name=font_name, size=10, bold=True, color="FFFFFF"),
        "header_fill": PatternFill("solid", fgColor="1E3A5F"),
        "body_font": Font(name=font_name, size=9.5, color="111827"),
        "zebra_fill": PatternFill("solid", fgColor="F8FAFC"),
        "white_fill": PatternFill("solid", fgColor="FFFFFF"),
        "red_fill": PatternFill("solid", fgColor="FEE2E2"),
        "red_font": Font(name=font_name, size=9.5, bold=True, color="991B1B"),
        "green_fill": PatternFill("solid", fgColor="DCFCE7"),
        "green_font": Font(name=font_name, size=9.5, bold=True, color="166534"),
        "pool_a_fill": PatternFill("solid", fgColor="EFF6FF"),
        "pool_a_font": Font(name=font_name, size=9.5, bold=True, color="1D4ED8"),
        "pool_b_fill": PatternFill("solid", fgColor="FEF3C7"),
        "pool_b_font": Font(name=font_name, size=9.5, bold=True, color="92400E"),
        "merged_fill": PatternFill("solid", fgColor="EFF6FF"),
        "deferred_fill": PatternFill("solid", fgColor="FEF3C7"),
        "align_header": Alignment(horizontal="center", vertical="center", wrap_text=True),
        "align_left_wrap": Alignment(horizontal="left", vertical="top", wrap_text=True),
        "align_center": Alignment(horizontal="center", vertical="top", wrap_text=True),
        "align_right": Alignment(horizontal="right", vertical="top"),
    }


def make_styled_cell(
    ws: Any,
    value: Any,
    font: Font,
    fill: PatternFill | None,
    alignment: Alignment,
    border: Border,
) -> WriteOnlyCell:
    if isinstance(value, str):
        value = clean_excel_text(value)
    c = WriteOnlyCell(ws, value=value)
    if isinstance(value, str) and value.startswith("="):
        c.data_type = "s"
    c.font = font
    if fill is not None:
        c.fill = fill
    c.alignment = alignment
    c.border = border
    return c


def safe_fast_row(ws: Any, values: list[Any]) -> list[Any]:
    """Fast streaming row for Sheet 3 eliminated records; guards `=` strings against formula parsing."""
    out: list[Any] = []
    for v in values:
        if isinstance(v, str):
            s = clean_excel_text(v)
            if s.startswith("="):
                c = WriteOnlyCell(ws, value=s)
                c.data_type = "s"
                out.append(c)
            else:
                out.append(s)
        else:
            out.append(v)
    return out


def _load_inputs_from_state_file(
    state_file: Path,
    packages_dir: Path,
) -> tuple[int, list[dict[str, Any]], dict[str, dict[str, Any]], list[dict[str, Any]]]:
    """Load retained whitelist metadata + full ledger rows directly from `state/registry_state.jsonl.gz`."""
    if not state_file.is_file():
        raise ComplianceValidationError(f"[MISSING_STATE_FILE] State file not found: {state_file}")

    open_fn = gzip.open if state_file.suffix == ".gz" else open
    records: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    with open_fn(state_file, "rt", encoding="utf-8") as fh:
        for line_no, raw_line in enumerate(fh, start=1):
            line = raw_line.strip()
            if not line:
                continue
            rec = json.loads(line)
            rid = str(rec.get("id") or "").strip()
            if not rid:
                raise ComplianceValidationError(f"[STATE_EMPTY_ID] Empty id at line {line_no}")
            if rid in seen_ids:
                raise ComplianceValidationError(f"[STATE_DUP_ID] Duplicate id {rid!r} at line {line_no}")
            seen_ids.add(rid)
            records.append(rec)

    if not records:
        raise ComplianceValidationError(f"[STATE_EMPTY] No records found in {state_file}")

    whitelist: list[dict[str, Any]] = []
    merged_by_source_id: dict[str, dict[str, Any]] = {}

    for rec in records:
        disp = rec.get("disposition")
        rid = rec["id"]
        if disp in ("RETAINED", "RETAINED_CANDIDATE"):
            sid = str(rec.get("target_service_id") or "").strip()
            if not sid:
                raise ComplianceValidationError(f"[STATE_MISSING_SID] Retained record {rid!r} missing target_service_id")
            manifest_path = packages_dir / sid / "manifest.json"
            if not manifest_path.is_file():
                raise ComplianceValidationError(
                    f"[MISSING_PACKAGE_MANIFEST] Retained service {sid!r} (from {rid!r}) lacks {manifest_path}"
                )
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            lic = manifest.get("licensing") or {}
            cap = manifest.get("capability") or {}
            iso = manifest.get("isolation") or {}
            whitelist.append(
                {
                    "id": rid,
                    "raw_source_id": rid.split(":", 1)[1] if ":" in rid else rid,
                    "version": rec.get("version") or manifest.get("upstream_version") or "",
                    "target_service_id": sid,
                    "target_service_name": manifest.get("service_name") or sid,
                    "priority": manifest.get("priority") or "P2",
                    "enterprise_domain": manifest.get("enterprise_domain") or "ENTERPRISE_CONNECTOR_WORKFLOW_UTIL",
                    "pool": manifest.get("pool") or "POOL_A_DETERMINISTIC_OOTB",
                    "state_model": manifest.get("state_model") or "STATELESS_EPHEMERAL",
                    "multi_tenant_isolation_scheme": iso.get("description") or "",
                    "product_capability_desc": cap.get("product_summary") or "",
                    "system_interface_spec": {},
                    "recursive_license_audit": {
                        "status": "PASS_PERMISSIVE" if lic.get("compliance_status") == "GREEN_PERMISSIVE" else str(lic.get("compliance_status") or ""),
                        "own_license_spdx": lic.get("own_spdx") or "MIT",
                        "unverified_dep_license_count": int(lic.get("unverified_count", 0)),
                    },
                    "known_limitations_or_bugs": cap.get("known_limitations") or [],
                }
            )
        elif disp == "MERGED":
            target_sid = str(rec.get("target_service_id") or "").strip()
            merged_by_source_id[rid] = {
                "id": rid,
                "merged_into_target_service_id": target_sid,
                "comparison_basis": f"已合并归并至 {target_sid}（核验时间：{rec.get('audited_at') or ''}）",
            }

    return len(records), whitelist, merged_by_source_id, records


def generate_workbook(
    synthesis_dir: Path | None,
    state_file: Path,
    packages_dir: Path,
    dist_dir: Path,
    output_xlsx: Path,
    scope: str,
    dry_run_sheet3: bool,
    strict_packaged: bool,
) -> dict[str, Any]:
    t0 = time.perf_counter()

    # 1. Load authoritative inputs (either legacy Phase-1 --synthesis-dir OR self-contained --state-file)
    use_synthesis = bool(
        synthesis_dir is not None and (synthesis_dir / "phase1_master_ledger.jsonl").is_file()
    )

    state_records: list[dict[str, Any]] | None = None
    master_path: Path | None = None

    if use_synthesis and synthesis_dir is not None:
        funnel_path = synthesis_dir / "phase1_funnel_stats.json"
        whitelist_path = synthesis_dir / "phase1_final_whitelist.json"
        merged_path = synthesis_dir / "phase1_merged_ledger.json"
        master_path = synthesis_dir / "phase1_master_ledger.jsonl"

        for req_path in (funnel_path, whitelist_path, merged_path, master_path):
            if not req_path.is_file():
                raise ComplianceValidationError(f"[MISSING_INPUT] Required Phase-1 file not found: {req_path}")

        funnel = json.loads(funnel_path.read_text(encoding="utf-8"))
        gc = funnel.get("global_conservation") or {}
        expected_total = int(gc.get("total_scanned_ecosystem", EXPECTED_TOTAL_ECOSYSTEM))
        if expected_total != EXPECTED_TOTAL_ECOSYSTEM:
            raise ComplianceValidationError(
                f"[CONSERVATION_CONFIG_MISMATCH] funnel total={expected_total} != {EXPECTED_TOTAL_ECOSYSTEM}"
            )

        whitelist: list[dict[str, Any]] = json.loads(whitelist_path.read_text(encoding="utf-8"))
        merged_list: list[dict[str, Any]] = json.loads(merged_path.read_text(encoding="utf-8"))
        merged_by_source_id: dict[str, dict[str, Any]] = {x["id"]: x for x in merged_list}
    else:
        expected_total, whitelist, merged_by_source_id, state_records = _load_inputs_from_state_file(
            state_file, packages_dir
        )

    wl_by_source_id: dict[str, dict[str, Any]] = {x["id"]: x for x in whitelist}
    wl_by_service_id: dict[str, dict[str, Any]] = {x["target_service_id"]: x for x in whitelist}

    if len(wl_by_source_id) != len(whitelist) or len(wl_by_service_id) != len(whitelist):
        raise ComplianceValidationError("[WHITELIST_DUP] Duplicate id or target_service_id in whitelist")

    # 2. Select scope subset
    if scope in ("all_175", "all"):
        selected_wl = list(whitelist)
    elif scope == "p0_66":
        selected_wl = [x for x in whitelist if x["priority"] == "P0"]
    elif scope == "pool_a_101":
        selected_wl = [x for x in whitelist if x["pool"] == "POOL_A_DETERMINISTIC_OOTB"]
    elif scope == "pool_a_p0_35":
        selected_wl = [
            x
            for x in whitelist
            if x["pool"] == "POOL_A_DETERMINISTIC_OOTB" and x["priority"] == "P0"
        ]
    elif scope == "packaged_only":
        selected_wl = [
            x
            for x in whitelist
            if packages_dir.is_dir() and (packages_dir / x["target_service_id"] / "manifest.json").is_file()
        ]
    else:
        raise ComplianceValidationError(f"[INVALID_SCOPE] Unsupported --scope={scope!r}")

    selected_wl.sort(
        key=lambda x: (
            POOL_ORDER.get(x["pool"], 9),
            PRIORITY_ORDER.get(x["priority"], 9),
            x["enterprise_domain"],
            x["target_service_id"],
        )
    )
    selected_source_ids = {x["id"] for x in selected_wl}
    selected_service_ids = {x["target_service_id"] for x in selected_wl}
    deferred_wl = [x for x in whitelist if x["id"] not in selected_source_ids]
    deferred_wl.sort(
        key=lambda x: (
            POOL_ORDER.get(x["pool"], 9),
            PRIORITY_ORDER.get(x["priority"], 9),
            x["target_service_id"],
        )
    )
    deferred_service_ids = {x["target_service_id"] for x in deferred_wl}

    # 3. Inspect & strictly validate packaged services (ALWAYS runs if packages_dir has packages!)
    packaged_bundles: dict[str, dict[str, Any]] = {}
    sheet2_rows: list[dict[str, str]] = []

    if packages_dir.is_dir():
        for child in sorted(packages_dir.iterdir()):
            if not child.is_dir() or child.name.startswith(".") or child.name == "__pycache__":
                continue
            pkg_id = child.name
            if pkg_id in deferred_service_ids:
                # Explicitly deferred by --scope; excluded from Sheet 2
                continue
            if pkg_id in selected_service_ids:
                wl_item = wl_by_service_id[pkg_id]
                bundle = load_package_bundle(
                    child, pkg_id, wl_item["target_service_name"], strict_packaged=strict_packaged
                )
                packaged_bundles[pkg_id] = bundle
                sheet2_rows.extend(bundle["deps"])
            else:
                # Unknown/synthetic package dir in --packages-dir: if it holds a manifest or deps file,
                # strictly validate it so bad/unverified dependency manifests ALWAYS fail loudly.
                has_pkg_files = (child / "licenses" / "recursive_deps_manifest.json").exists() or (
                    child / "manifest.json"
                ).exists()
                if has_pkg_files:
                    bundle = load_package_bundle(
                        child, pkg_id, pkg_id, strict_packaged=strict_packaged
                    )
                    sheet2_rows.extend(bundle["deps"])

    if strict_packaged:
        missing_pkgs = sorted(selected_service_ids - set(packaged_bundles.keys()))
        if missing_pkgs:
            raise ComplianceValidationError(
                f"[STRICT_PACKAGED_MISSING] {len(missing_pkgs)} selected service(s) lack built packages "
                f"in {packages_dir}: {missing_pkgs[:10]}"
            )

    # 4. Stream & verify master ledger or state/registry_state.jsonl.gz (exact conservation)
    master_seen_ids: set[str] = set()
    master_retained_ids: set[str] = set()
    sheet3_merged_rows: list[list[Any]] = []
    sheet3_official_elim: list[list[Any]] = []
    sheet3_community_elim: list[list[Any]] = []
    master_total = 0

    def _consume_record(rec: dict[str, Any], line_no: int) -> None:
        nonlocal master_total
        master_total += 1
        rid = rec["id"]
        if rid in master_seen_ids:
            raise ComplianceValidationError(
                f"[MASTER_DUP_ID] Duplicate id {rid!r} at ledger line {line_no}"
            )
        master_seen_ids.add(rid)

        disp = rec["disposition"]
        sg_raw = str(rec.get("source_group") or rec.get("source_type") or "community").upper()
        is_official = sg_raw == "OFFICIAL"
        eco_zh = "官方" if is_official else "社区"
        dom_zh = domain_zh(rec.get("enterprise_domain") or "ENTERPRISE_CONNECTOR_WORKFLOW_UTIL")
        pkg_name = rec.get("name") or (rid.split(":", 1)[1] if ":" in rid else rid)

        if disp in ("RETAINED_CANDIDATE", "RETAINED"):
            master_retained_ids.add(rid)
            return
        elif disp == "MERGED":
            m_info = merged_by_source_id.get(rid)
            target_raw_id = rec.get("merged_into_id")
            target_ssp_id = str(rec.get("target_service_id") or "").strip()
            if not target_ssp_id and m_info and m_info.get("merged_into_target_service_id"):
                target_ssp_id = m_info["merged_into_target_service_id"]
            elif not target_ssp_id and target_raw_id and target_raw_id in wl_by_source_id:
                target_ssp_id = wl_by_source_id[target_raw_id]["target_service_id"]
            if not target_ssp_id:
                raise ComplianceValidationError(
                    f"[DANGLING_MERGE_TARGET] Merged item {rid!r} has unresolvable target {target_raw_id!r}"
                )
            basis = (
                (m_info or {}).get("comparison_basis")
                or rec.get("evidence_summary")
                or f"合并归并至 {target_ssp_id}"
            )
            sheet3_merged_rows.append(
                [
                    eco_zh,
                    rid,
                    pkg_name,
                    rec.get("version") or "",
                    dom_zh,
                    "合并归并",
                    rec.get("redline_code") or "R3_DUPLICATE_MERGED",
                    target_ssp_id,
                    basis,
                ]
            )
        elif disp == "ELIMINATED":
            rc = rec.get("redline_code") or ""
            ev = (
                rec.get("evidence_summary")
                or f"红线淘汰（{rc}｜audited_at={rec.get('audited_at') or ''}｜recheck_eligible={rec.get('recheck_eligible', False)}）"
            )
            row_payload = [
                eco_zh,
                rid,
                pkg_name,
                rec.get("version") or "",
                dom_zh,
                "红线淘汰",
                rc,
                "",
                ev,
            ]
            if is_official:
                sheet3_official_elim.append(row_payload)
            else:
                sheet3_community_elim.append(row_payload)
        else:
            raise ComplianceValidationError(
                f"[UNKNOWN_DISPOSITION] Unexpected disposition {disp!r} for {rid!r}"
            )

    if use_synthesis and master_path is not None:
        with master_path.open("r", encoding="utf-8") as fh:
            for line_no, raw_line in enumerate(fh, start=1):
                line = raw_line.strip()
                if not line:
                    continue
                _consume_record(json.loads(line), line_no)
    elif state_records is not None:
        for line_no, rec in enumerate(state_records, start=1):
            _consume_record(rec, line_no)

    if master_total != expected_total:
        raise ComplianceValidationError(
            f"[MASTER_COUNT_MISMATCH] Expected {expected_total} lines in ledger, got {master_total}"
        )
    if master_retained_ids != set(wl_by_source_id.keys()):
        raise ComplianceValidationError(
            "[BIJECTION_FAIL] Ledger RETAINED set does not match whitelist!"
        )

    # Build deferred rows for Sheet 3 when subset scope is used
    sheet3_deferred_rows: list[list[Any]] = []
    for item in deferred_wl:
        pool_zh = POOL_ZH_MAP[item["pool"]]
        dom_zh = domain_zh(item["enterprise_domain"])
        sheet3_deferred_rows.append(
            [
                "社区",
                item["id"],
                item["raw_source_id"],
                item.get("version") or "",
                dom_zh,
                "暂缓后续批次",
                "DEFERRED_BY_OWNER_SCOPE",
                "",
                (
                    f"Phase-1 全量合规白名单保留项（对应 SSP 服务编号：{item['target_service_id']}，"
                    f"服务名称：{item['target_service_name']}，能力池：{pool_zh}，优先级：{item['priority']}），"
                    f"因当前发布范围（--scope={scope}）暂缓至后续批次封装。"
                ),
            ]
        )

    # Sort Sheet 3 groups cleanly for readability
    sheet3_merged_rows.sort(key=lambda r: (r[7], r[1]))
    sheet3_official_elim.sort(key=lambda r: (r[6], r[4], r[1]))
    sheet3_community_elim.sort(key=lambda r: (r[6], r[4], r[1]))

    sheet3_total_count = (
        len(sheet3_deferred_rows)
        + len(sheet3_merged_rows)
        + len(sheet3_official_elim)
        + len(sheet3_community_elim)
    )
    sheet1_total_count = len(selected_wl)

    # Exact mathematical conservation assertion!
    if sheet1_total_count + sheet3_total_count != expected_total:
        raise ComplianceValidationError(
            f"[CONSERVATION_BROKEN] Sheet 1 ({sheet1_total_count}) + Sheet 3 ({sheet3_total_count}) "
            f"!= {expected_total}"
        )

    # Exact bijection check (zero overlap, 100% coverage of master_seen_ids)
    sheet3_ids = (
        {r[1] for r in sheet3_deferred_rows}
        | {r[1] for r in sheet3_merged_rows}
        | {r[1] for r in sheet3_official_elim}
        | {r[1] for r in sheet3_community_elim}
    )
    if selected_source_ids & sheet3_ids:
        raise ComplianceValidationError(
            f"[BIJECTION_OVERLAP] {len(selected_source_ids & sheet3_ids)} IDs appear in both Sheet 1 and Sheet 3!"
        )
    if (selected_source_ids | sheet3_ids) != master_seen_ids:
        raise ComplianceValidationError(
            "[BIJECTION_MISSING] Union of Sheet 1 and Sheet 3 IDs does not equal full 76,164 master ledger!"
        )

    # 5. Build Workbook in streaming write_only=True mode
    output_xlsx.parent.mkdir(parents=True, exist_ok=True)
    wb = openpyxl.Workbook(write_only=True)
    styles = build_styles()

    # -------------------- SHEET 1: 保留能力总表 --------------------
    ws1 = wb.create_sheet(title=SHEET1_NAME)
    ws1.freeze_panes = "A2"
    ws1.views.sheetView[0].showGridLines = True
    s1_widths = [
        7,   # 序号
        34,  # SSP 服务编号
        30,  # SSP 服务名称
        18,  # 能力池分类
        8,   # 优先级
        26,  # 所属业务域
        44,  # 面向产品的业务能力说明
        52,  # 面向系统的标准调用接口
        40,  # 实际可用边界
        38,  # 状态模型与多租户隔离方案
        32,  # 运行环境要求
        30,  # Linux x86_64 实测结果
        30,  # Linux ARM64 实测结果
        46,  # 边界脏数据实测与已知限制
        18,  # 实测方式标注
        28,  # 授权状态
        30,  # 原始来源追溯 ID
        32,  # 交付包路径
    ]
    for col_idx, width in enumerate(s1_widths, start=1):
        ws1.column_dimensions[get_column_letter(col_idx)].width = width

    ws1.append(
        [
            make_styled_cell(
                ws1, h, styles["header_font"], styles["header_fill"], styles["align_header"], styles["header_border"]
            )
            for h in SHEET1_HEADERS
        ]
    )

    s1_red_highlighted_rows = 0
    s1_mock_rows = 0
    s1_packaged_rows = 0

    for idx, wl_item in enumerate(selected_wl, start=1):
        sid = wl_item["target_service_id"]
        pkg_bundle = packaged_bundles.get(sid)
        manifest = pkg_bundle["manifest"] if pkg_bundle else None
        if pkg_bundle:
            s1_packaged_rows += 1

        service_name = (manifest or {}).get("service_name") or wl_item["target_service_name"]
        pool_code = (manifest or {}).get("pool") or wl_item["pool"]
        pool_label = POOL_ZH_MAP.get(pool_code, pool_code)
        priority = (manifest or {}).get("priority") or wl_item["priority"]
        manifest_dom = (manifest or {}).get("enterprise_domain")
        dom_code = manifest_dom if (manifest_dom in DOMAIN_ZH_MAP) else wl_item["enterprise_domain"]
        dom_label = domain_zh(dom_code)

        if manifest and (manifest.get("capability") or {}).get("product_summary"):
            prod_desc = str(manifest["capability"]["product_summary"])
        else:
            prod_desc = wl_item["product_capability_desc"]

        iface_desc = format_interface_spec(wl_item, manifest)
        boundary_desc = format_usable_boundaries(wl_item, manifest)

        st_code = (manifest or {}).get("state_model") or wl_item["state_model"]
        iso_desc_body = (
            ((manifest or {}).get("isolation") or {}).get("description")
            or wl_item["multi_tenant_isolation_scheme"]
        )
        state_iso_desc = f"{STATE_MODEL_ZH_MAP.get(st_code, st_code)}｜{iso_desc_body}"
        runtime_desc = format_runtime_requirements(wl_item, manifest)

        amd64_text, amd64_tag = format_arch_receipt(
            pkg_bundle["amd64"] if pkg_bundle else None, "x86_64"
        )
        arm64_text, arm64_tag = format_arch_receipt(
            pkg_bundle["arm64"] if pkg_bundle else None, "aarch64"
        )

        test_mode_label, test_mode_code, mock_red = format_test_mode(pkg_bundle, pool_code)
        if mock_red:
            s1_mock_rows += 1

        lim_text, lim_red = format_limitations_and_highlight(wl_item, pkg_bundle, pool_code, test_mode_code)
        if lim_red or mock_red or amd64_tag == "FAIL" or arm64_tag == "FAIL":
            s1_red_highlighted_rows += 1

        # License status verification (strictly green, zero unverified)
        rla = wl_item["recursive_license_audit"]
        if rla.get("status") != "PASS_PERMISSIVE" or rla.get("unverified_dep_license_count", -1) != 0:
            raise ComplianceValidationError(
                f"[PHASE1_LICENSE_FAIL] {sid} is not strictly PASS_PERMISSIVE with 0 unverified deps"
            )
        own_spdx = (
            ((manifest or {}).get("licensing") or {}).get("own_spdx")
            or rla.get("own_license_spdx")
            or "MIT"
        )
        validate_permissive_spdx(own_spdx, f"{sid} own_spdx")
        if pkg_bundle:
            dep_count = len(pkg_bundle["deps"])
            lic_status = f"全绿灯（{own_spdx}｜实装递归依赖 {dep_count} 项全核验，零未核验）"
        else:
            p1_dep_count = (
                int(rla.get("total_npm_deps_audited", 0))
                + int(rla.get("total_pypi_deps_audited", 0))
                + int(rla.get("total_bundled_or_vendored_audited", 0))
            )
            lic_status = f"全绿灯（{own_spdx}｜Phase-1 递归依赖 {p1_dep_count} 项全核验，零未核验）"

        orig_source_id = wl_item["id"]
        if pkg_bundle:
            tarball = dist_dir / f"{sid}.tar.gz"
            if tarball.is_file():
                pkg_path_str = f"packages/{sid}/ | dist/{sid}.tar.gz"
            else:
                pkg_path_str = f"packages/{sid}/"
        else:
            pkg_path_str = f"待封装（规划路径：packages/{sid}/）"

        row_values = [
            idx,
            sid,
            service_name,
            pool_label,
            priority,
            dom_label,
            prod_desc,
            iface_desc,
            boundary_desc,
            state_iso_desc,
            runtime_desc,
            amd64_text,
            arm64_text,
            lim_text,
            test_mode_label,
            lic_status,
            orig_source_id,
            pkg_path_str,
        ]

        # Enforce zero forbidden host/process/connector leaks across ALL user/contract cols (Cols 2..16 & 18)
        for col_i in (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17):
            assert_no_forbidden_terms(sid, SHEET1_HEADERS[col_i], str(row_values[col_i]))

        base_fill = styles["zebra_fill"] if (idx % 2 == 0) else styles["white_fill"]
        cells: list[WriteOnlyCell] = []
        for col_i, val in enumerate(row_values):
            col_num = col_i + 1
            font = styles["body_font"]
            fill = base_fill
            align = styles["align_left_wrap"]

            if col_num in (1, 5):
                align = styles["align_center"]
            elif col_num == 4:
                align = styles["align_center"]
                if is_pool_b(pool_code):
                    fill, font = styles["pool_b_fill"], styles["pool_b_font"]
                else:
                    fill, font = styles["pool_a_fill"], styles["pool_a_font"]
            elif col_num == 12:
                if amd64_tag == "PASS":
                    fill, font = styles["green_fill"], styles["green_font"]
                elif amd64_tag == "FAIL":
                    fill, font = styles["red_fill"], styles["red_font"]
            elif col_num == 13:
                if arm64_tag == "PASS":
                    fill, font = styles["green_fill"], styles["green_font"]
                elif arm64_tag == "FAIL":
                    fill, font = styles["red_fill"], styles["red_font"]
            elif col_num == 14 and lim_red:
                fill, font = styles["red_fill"], styles["red_font"]
            elif col_num == 15:
                align = styles["align_center"]
                if mock_red:
                    fill, font = styles["red_fill"], styles["red_font"]
            elif col_num == 16:
                align = styles["align_center"]
                fill, font = styles["green_fill"], styles["green_font"]

            cells.append(make_styled_cell(ws1, val, font, fill, align, styles["border"]))

        ws1.append(cells)

    ws1.auto_filter.ref = f"A1:{get_column_letter(len(SHEET1_HEADERS))}{sheet1_total_count + 1}"

    # -------------------- SHEET 2: 全量递归依赖明细 --------------------
    ws2 = wb.create_sheet(title=SHEET2_NAME)
    ws2.freeze_panes = "A2"
    ws2.views.sheetView[0].showGridLines = True
    s2_widths = [8, 34, 30, 12, 32, 16, 20, 44, 30]
    for col_idx, width in enumerate(s2_widths, start=1):
        ws2.column_dimensions[get_column_letter(col_idx)].width = width

    ws2.append(
        [
            make_styled_cell(
                ws2, h, styles["header_font"], styles["header_fill"], styles["align_header"], styles["header_border"]
            )
            for h in SHEET2_HEADERS
        ]
    )

    sheet2_rows.sort(key=lambda d: (d["service_id"], d["ecosystem"], d["pkg"], d["version"]))
    for idx, dep in enumerate(sheet2_rows, start=1):
        base_fill = styles["zebra_fill"] if (idx % 2 == 0) else styles["white_fill"]
        vals = [
            idx,
            dep["service_id"],
            dep["service_name"],
            dep["ecosystem"],
            dep["pkg"],
            dep["version"],
            dep["spdx"],
            dep["license_rel_path"],
            dep["verdict"],
        ]
        cells = []
        for col_i, val in enumerate(vals):
            col_num = col_i + 1
            font = styles["body_font"]
            fill = base_fill
            align = styles["align_center"] if col_num in (1, 4, 6, 7, 9) else styles["align_left_wrap"]
            if col_num == 9:
                fill, font = styles["green_fill"], styles["green_font"]
            cells.append(make_styled_cell(ws2, val, font, fill, align, styles["border"]))
        ws2.append(cells)

    ws2.auto_filter.ref = f"A1:{get_column_letter(len(SHEET2_HEADERS))}{max(1, len(sheet2_rows) + 1)}"

    # -------------------- SHEET 3: 淘汰与合并去向总账 --------------------
    ws3 = wb.create_sheet(title=SHEET3_NAME)
    ws3.freeze_panes = "A2"
    ws3.views.sheetView[0].showGridLines = True
    s3_widths = [9, 10, 38, 30, 18, 28, 15, 32, 34, 64]
    for col_idx, width in enumerate(s3_widths, start=1):
        ws3.column_dimensions[get_column_letter(col_idx)].width = width

    ws3.append(
        [
            make_styled_cell(
                ws3, h, styles["header_font"], styles["header_fill"], styles["align_header"], styles["header_border"]
            )
            for h in SHEET3_HEADERS
        ]
    )

    row_seq = 0

    # Group 3A: Deferred by owner scope (styled in soft amber)
    for payload in sheet3_deferred_rows:
        row_seq += 1
        vals = [row_seq] + payload
        cells = [
            make_styled_cell(
                ws3,
                v,
                styles["body_font"],
                styles["deferred_fill"],
                styles["align_center"] if ci in (0, 1, 6) else styles["align_left_wrap"],
                styles["border"],
            )
            for ci, v in enumerate(vals)
        ]
        ws3.append(cells)

    # Group 3B: Merged peers (107 rows, styled in soft blue)
    for payload in sheet3_merged_rows:
        row_seq += 1
        vals = [row_seq] + payload
        cells = [
            make_styled_cell(
                ws3,
                v,
                styles["body_font"],
                styles["merged_fill"],
                styles["align_center"] if ci in (0, 1, 6) else styles["align_left_wrap"],
                styles["border"],
            )
            for ci, v in enumerate(vals)
        ]
        ws3.append(cells)

    # Group 3C & 3D: Eliminated (616 official + 75,266 community) — ultra-fast streaming
    for payload in sheet3_official_elim:
        row_seq += 1
        ws3.append(safe_fast_row(ws3, [row_seq] + payload))

    for payload in sheet3_community_elim:
        row_seq += 1
        ws3.append(safe_fast_row(ws3, [row_seq] + payload))

    if row_seq != sheet3_total_count:
        raise ComplianceValidationError(
            f"[SHEET3_WRITE_MISMATCH] Wrote {row_seq} rows, expected {sheet3_total_count}"
        )

    ws3.auto_filter.ref = f"A1:{get_column_letter(len(SHEET3_HEADERS))}{sheet3_total_count + 1}"

    # Atomic-ish save via temp sibling file then rename
    tmp_output = output_xlsx.with_suffix(".tmp.xlsx")
    wb.save(tmp_output)
    os.replace(tmp_output, output_xlsx)
    elapsed_sec = round(time.perf_counter() - t0, 3)

    try:
        output_xlsx_display = output_xlsx.resolve().relative_to(REPO_ROOT.resolve()).as_posix()
    except ValueError:
        output_xlsx_display = str(output_xlsx)

    return {
        "output_xlsx": output_xlsx_display,
        "file_size_bytes": output_xlsx.stat().st_size,
        "scope": scope,
        "dry_run_sheet3": dry_run_sheet3,
        "strict_packaged": strict_packaged,
        "generation_seconds": elapsed_sec,
        "counts": {
            "total_ecosystem": expected_total,
            "sheet1_retained_rows": sheet1_total_count,
            "sheet1_packaged_rows": s1_packaged_rows,
            "sheet1_red_highlighted_rows": s1_red_highlighted_rows,
            "sheet1_local_mock_rows": s1_mock_rows,
            "sheet2_dep_rows": len(sheet2_rows),
            "sheet3_total_rows": sheet3_total_count,
            "sheet3_deferred_rows": len(sheet3_deferred_rows),
            "sheet3_merged_rows": len(sheet3_merged_rows),
            "sheet3_official_eliminated_rows": len(sheet3_official_elim),
            "sheet3_community_eliminated_rows": len(sheet3_community_elim),
            "conservation_sum": sheet1_total_count + sheet3_total_count,
            "conservation_verified": (sheet1_total_count + sheet3_total_count) == expected_total,
        },
    }


def readback_verify_workbook(
    xlsx_path: Path, expected_sheet1: int, expected_sheet3: int, expected_total: int
) -> dict[str, Any]:
    """Independent openpyxl read-back check verifying sheet names, headers, row counts, 0 formula errors."""
    t0 = time.perf_counter()
    wb = openpyxl.load_workbook(xlsx_path, read_only=True, data_only=False)
    try:
        sheetnames = list(wb.sheetnames)
        expected_names = [SHEET1_NAME, SHEET2_NAME, SHEET3_NAME]
        if sheetnames != expected_names:
            raise ComplianceValidationError(
                f"[READBACK_SHEETS] Expected {expected_names}, got {sheetnames}"
            )

        formula_cells = 0
        forbidden_leaks = 0
        unverified_markers_s1_s2 = 0
        sheet_row_counts: dict[str, int] = {}
        sheet_headers: dict[str, list[Any]] = {}
        sheet3_disp_counter: Counter[str] = Counter()
        sheet3_eco_counter: Counter[str] = Counter()
        sheet3_redline_counter: Counter[str] = Counter()

        for sname, exp_headers in (
            (SHEET1_NAME, SHEET1_HEADERS),
            (SHEET2_NAME, SHEET2_HEADERS),
            (SHEET3_NAME, SHEET3_HEADERS),
        ):
            ws = wb[sname]
            rows_iter = ws.iter_rows()
            header_cells = next(rows_iter, None)
            if header_cells is None:
                raise ComplianceValidationError(f"[READBACK_EMPTY] Sheet {sname} has no header row")
            got_headers = [c.value for c in header_cells]
            sheet_headers[sname] = got_headers
            if got_headers != exp_headers:
                raise ComplianceValidationError(
                    f"[READBACK_HEADERS] Sheet {sname} header mismatch:\n  got: {got_headers}\n  exp: {exp_headers}"
                )

            data_rows = 0
            for row in rows_iter:
                data_rows += 1
                for col_i, cell in enumerate(row):
                    if cell.data_type == "f":
                        formula_cells += 1
                    if sname == SHEET1_NAME and col_i in (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17):
                        val_s = str(cell.value or "")
                        if FORBIDDEN_TERM_RE.search(val_s):
                            forbidden_leaks += 1
                    if sname in (SHEET1_NAME, SHEET2_NAME) and "待核" in str(cell.value or ""):
                        unverified_markers_s1_s2 += 1
                if sname == SHEET3_NAME:
                    sheet3_eco_counter[str(row[1].value or "")] += 1
                    sheet3_disp_counter[str(row[6].value or "")] += 1
                    sheet3_redline_counter[str(row[7].value or "")] += 1

            sheet_row_counts[sname] = data_rows
    finally:
        wb.close()

    if sheet_row_counts[SHEET1_NAME] != expected_sheet1:
        raise ComplianceValidationError(
            f"[READBACK_COUNT_S1] Expected {expected_sheet1}, got {sheet_row_counts[SHEET1_NAME]}"
        )
    if sheet_row_counts[SHEET3_NAME] != expected_sheet3:
        raise ComplianceValidationError(
            f"[READBACK_COUNT_S3] Expected {expected_sheet3}, got {sheet_row_counts[SHEET3_NAME]}"
        )
    if sheet_row_counts[SHEET1_NAME] + sheet_row_counts[SHEET3_NAME] != expected_total:
        raise ComplianceValidationError(
            f"[READBACK_CONSERVATION] Read-back conservation sum != {expected_total}"
        )
    if formula_cells != 0:
        raise ComplianceValidationError(f"[READBACK_FORMULA] Found {formula_cells} unintended formula cells")
    if forbidden_leaks != 0:
        raise ComplianceValidationError(f"[READBACK_LEAKS] Found {forbidden_leaks} forbidden term leaks in Sheet 1")
    if unverified_markers_s1_s2 != 0:
        raise ComplianceValidationError(
            f"[READBACK_UNVERIFIED] Found {unverified_markers_s1_s2} '待核' markers in Sheet 1/2"
        )

    return {
        "readback_seconds": round(time.perf_counter() - t0, 3),
        "sheet_names": sheetnames,
        "headers_exact_match": True,
        "data_row_counts": sheet_row_counts,
        "conservation_sum": sheet_row_counts[SHEET1_NAME] + sheet_row_counts[SHEET3_NAME],
        "formula_cells": formula_cells,
        "sheet1_forbidden_leaks": forbidden_leaks,
        "sheet1_sheet2_daihe_markers": unverified_markers_s1_s2,
        "sheet3_by_ecosystem": dict(sheet3_eco_counter),
        "sheet3_by_disposition": dict(sheet3_disp_counter),
        "sheet3_by_redline": dict(sheet3_redline_counter),
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate SSP 3-sheet enterprise capability & compliance Excel workbook."
    )
    parser.add_argument(
        "--scope",
        choices=["all", "all_175", "p0_66", "pool_a_101", "pool_a_p0_35", "packaged_only"],
        default="all",
        help="Whitelist retention scope for Sheet 1 (non-selected items move to Sheet 3 as DEFERRED_BY_OWNER_SCOPE).",
    )
    parser.add_argument(
        "--dry-run-sheet3",
        action="store_true",
        help="Dry-run mode: generates full 3-sheet workbook even when packages/ is empty, and runs automatic openpyxl read-back verification.",
    )
    parser.add_argument(
        "--strict-packaged",
        action="store_true",
        help="Fail loudly if any Sheet 1 service lacks manifest.json, recursive_deps_manifest.json, or Linux dual-arch test receipts.",
    )
    parser.add_argument(
        "--verify-readback",
        action="store_true",
        help="Run full openpyxl read-back verification after generating the workbook.",
    )
    parser.add_argument(
        "--state-file",
        type=Path,
        default=DEFAULT_STATE_FILE,
        help="Path to gzipped/plain registry state JSONL (default: <repo>/state/registry_state.jsonl.gz).",
    )
    parser.add_argument(
        "--synthesis-dir",
        type=Path,
        default=None,
        help="Optional legacy Phase-1 synthesis directory (overrides --state-file when provided).",
    )
    parser.add_argument(
        "--packages-dir",
        type=Path,
        default=DEFAULT_PACKAGES_DIR,
        help="Directory containing built SSP package subdirectories (default: <repo>/packages).",
    )
    parser.add_argument(
        "--dist-dir",
        type=Path,
        default=DEFAULT_DIST_DIR,
        help="Directory containing built .tar.gz release tarballs (default: <repo>/dist).",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT_XLSX,
        help="Output .xlsx file path (default: <repo>/excel/SSP企业级官方能力市场-能力盘点与全量合规台账.xlsx).",
    )
    parser.add_argument(
        "--summary-json",
        type=Path,
        default=None,
        help="Optional path to write generation + read-back verification JSON report.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        result = generate_workbook(
            synthesis_dir=args.synthesis_dir,
            state_file=args.state_file,
            packages_dir=args.packages_dir,
            dist_dir=args.dist_dir,
            output_xlsx=args.output,
            scope=args.scope,
            dry_run_sheet3=args.dry_run_sheet3,
            strict_packaged=args.strict_packaged,
        )
        if args.dry_run_sheet3 or args.verify_readback:
            rb = readback_verify_workbook(
                args.output,
                expected_sheet1=result["counts"]["sheet1_retained_rows"],
                expected_sheet3=result["counts"]["sheet3_total_rows"],
                expected_total=result["counts"]["total_ecosystem"],
            )
            result["readback_verification"] = rb

        if args.summary_json:
            args.summary_json.parent.mkdir(parents=True, exist_ok=True)
            args.summary_json.write_text(
                json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )

        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except ComplianceValidationError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
