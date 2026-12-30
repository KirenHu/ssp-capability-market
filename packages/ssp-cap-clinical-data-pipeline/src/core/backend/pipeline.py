"""Medical data acquisition and governance pipeline.

Eight stages run in order on one uploaded CSV/Excel file (or the built-in
synthetic sample):

    ingest -> profile -> mapping -> cleaning -> standardize -> quality
           -> deidentify -> load

Every stage records metrics, rule issues and before/after samples so the
client can visualise how the data changed. Jobs run in a background thread
and are polled through ``get_job``.
"""
from __future__ import annotations

import base64
import csv
import datetime as dt
import hashlib
import hmac
import io
import json
import os
import random
import re
import sqlite3
import threading
import time
import traceback
import unicodedata
import uuid
from collections import Counter
from pathlib import Path

VERSION = "1.0.0"
BASE_DIR = Path(__file__).resolve().parent
MAX_XLSX_BYTES = 50 * 1024 * 1024
MAX_XLSX_ROWS = 100_000

def _get_output_dir() -> Path:
    val = os.environ.get("MEDPIPE_OUTPUT_DIR", "").strip()
    if not val:
        raise RuntimeError("MEDPIPE_OUTPUT_DIR must be explicitly bound to tenant --data directory")
    return Path(val).resolve()

OUTPUT_DIR = Path(os.environ["MEDPIPE_OUTPUT_DIR"]).resolve() if os.environ.get("MEDPIPE_OUTPUT_DIR") else Path("/nonexistent_medpipe_output")
MAX_ISSUES_PER_STAGE = 300
MAX_SAMPLES = 8
MAX_JOBS = 30

STAGES = ["ingest", "profile", "mapping", "cleaning", "standardize", "quality", "deidentify", "load"]

# --------------------------------------------------------------------------
# Standard model and dictionaries
# --------------------------------------------------------------------------

FIELDS = [
    "patient_id", "name", "gender", "birth_date", "id_card", "phone", "address",
    "visit_id", "visit_date", "department", "diagnosis", "icd10",
    "lab_item", "lab_value", "lab_unit", "doctor",
]
OUTPUT_FIELDS = FIELDS + ["age"]
REQUIRED = ["patient_id", "visit_date"]
IMPORTANT = ["patient_id", "name", "gender", "birth_date", "visit_date", "department", "diagnosis", "lab_item", "lab_value"]

SYNONYMS = {
    "patient_id": ["patient_id", "patientid", "pid", "患者id", "患者编号", "病人id", "病人编号", "病案号", "患者唯一号", "empi", "mrn"],
    "name": ["name", "patient_name", "patientname", "姓名", "患者姓名", "病人姓名"],
    "gender": ["gender", "sex", "性别"],
    "birth_date": ["birth_date", "birthdate", "birthday", "dob", "出生日期", "出生年月日", "生日"],
    "id_card": ["id_card", "idcard", "id_no", "idno", "身份证号", "身份证号码", "证件号码", "证件号"],
    "phone": ["phone", "mobile", "tel", "telephone", "联系电话", "电话", "手机号", "手机号码", "联系方式"],
    "address": ["address", "addr", "住址", "家庭住址", "现住址", "地址", "联系地址"],
    "visit_id": ["visit_id", "visitid", "encounter_id", "就诊号", "就诊流水号", "门诊号", "住院号", "挂号号"],
    "visit_date": ["visit_date", "visitdate", "visit_time", "encounter_date", "就诊日期", "就诊时间", "门诊日期", "入院日期", "检查日期"],
    "department": ["department", "dept", "科室", "科室名称", "就诊科室", "门诊科室"],
    "diagnosis": ["diagnosis", "diag", "dx", "诊断", "诊断名称", "主要诊断", "临床诊断", "出院诊断"],
    "icd10": ["icd10", "icd_10", "icd", "icd编码", "诊断编码", "疾病编码"],
    "lab_item": ["lab_item", "test_item", "test_name", "检验项目", "检验项目名称", "化验项目", "项目名称"],
    "lab_value": ["lab_value", "result", "test_result", "value", "检验结果", "结果", "结果值", "化验结果"],
    "lab_unit": ["lab_unit", "unit", "units", "单位", "结果单位", "计量单位"],
    "doctor": ["doctor", "physician", "医生", "主治医生", "接诊医生", "医师", "开单医生"],
}

ICD10 = [
    ("E11.9", "2型糖尿病", ["2型糖尿病", "ii型糖尿病", "2型糖尿病不伴有并发症", "糖尿病2型", "t2dm", "糖尿病"]),
    ("E10.9", "1型糖尿病", ["1型糖尿病", "i型糖尿病", "t1dm"]),
    ("I10", "原发性高血压", ["高血压", "原发性高血压", "高血压病", "htn", "高血压1级", "高血压2级", "高血压3级"]),
    ("I25.1", "冠状动脉粥样硬化性心脏病", ["冠心病", "冠状动脉粥样硬化性心脏病", "chd"]),
    ("I48", "心房颤动", ["房颤", "心房颤动", "af"]),
    ("I63.9", "脑梗死", ["脑梗死", "脑梗塞", "脑梗", "缺血性脑卒中"]),
    ("J06.9", "急性上呼吸道感染", ["上感", "上呼吸道感染", "急性上呼吸道感染", "感冒"]),
    ("J18.9", "肺炎", ["肺炎", "社区获得性肺炎", "pneumonia"]),
    ("J44.9", "慢性阻塞性肺疾病", ["慢阻肺", "copd", "慢性阻塞性肺疾病", "慢性阻塞性肺病"]),
    ("J45.9", "哮喘", ["哮喘", "支气管哮喘"]),
    ("K29.7", "胃炎", ["胃炎", "慢性胃炎"]),
    ("K35.8", "急性阑尾炎", ["阑尾炎", "急性阑尾炎"]),
    ("K80.2", "胆囊结石", ["胆结石", "胆囊结石"]),
    ("N18.9", "慢性肾脏病", ["慢性肾病", "慢性肾脏病", "ckd"]),
    ("E78.5", "高脂血症", ["高脂血症", "高血脂", "血脂异常"]),
    ("E03.9", "甲状腺功能减退症", ["甲减", "甲状腺功能减退", "甲状腺功能减退症"]),
    ("M81.9", "骨质疏松", ["骨质疏松", "骨质疏松症"]),
    ("B18.1", "慢性乙型病毒性肝炎", ["乙肝", "慢性乙型肝炎", "慢性乙肝", "慢性乙型病毒性肝炎"]),
    ("C34.9", "肺恶性肿瘤", ["肺癌", "肺恶性肿瘤"]),
    ("D64.9", "贫血", ["贫血"]),
]

DEPARTMENTS = {
    "内分泌科": ["内分泌", "内分泌科", "内分泌代谢科", "endocrinology"],
    "心血管内科": ["心内", "心内科", "心血管内科", "心血管科", "cardiology"],
    "神经内科": ["神内", "神经内科", "neurology"],
    "呼吸内科": ["呼吸科", "呼吸内科", "呼吸与危重症医学科", "respiratory"],
    "消化内科": ["消化科", "消化内科", "gastroenterology"],
    "肾内科": ["肾内", "肾内科", "肾脏内科", "nephrology"],
    "普外科": ["普外", "普通外科", "普外科", "general surgery"],
    "全科医学科": ["全科", "全科医学科", "门诊全科", "general practice"],
    "感染科": ["感染科", "传染科", "肝病科", "infectious disease"],
    "骨科": ["骨科", "orthopedics"],
    "肿瘤科": ["肿瘤科", "肿瘤内科", "oncology"],
    "血液科": ["血液科", "血液内科", "hematology"],
}

# code: (standard name, standard unit, plausible range, synonyms, {unit: factor to standard})
LAB_ITEMS = {
    "GLU": ("葡萄糖", "mmol/L", (1.0, 40.0), ["glu", "血糖", "葡萄糖", "空腹血糖", "fbg", "血葡萄糖"], {"mg/dL": 1 / 18.0}),
    "HbA1c": ("糖化血红蛋白", "%", (3.0, 20.0), ["hba1c", "糖化血红蛋白", "糖化"], {}),
    "TC": ("总胆固醇", "mmol/L", (1.0, 20.0), ["tc", "总胆固醇", "胆固醇", "chol"], {"mg/dL": 1 / 38.67}),
    "TG": ("甘油三酯", "mmol/L", (0.1, 30.0), ["tg", "甘油三酯", "三酰甘油"], {"mg/dL": 1 / 88.57}),
    "CREA": ("肌酐", "μmol/L", (20.0, 2000.0), ["crea", "cr", "肌酐", "血肌酐", "scr"], {"mg/dL": 88.4}),
    "WBC": ("白细胞计数", "10^9/L", (0.5, 100.0), ["wbc", "白细胞", "白细胞计数"], {}),
    "HGB": ("血红蛋白", "g/L", (30.0, 250.0), ["hgb", "hb", "血红蛋白"], {"g/dL": 10.0}),
    "ALT": ("丙氨酸氨基转移酶", "U/L", (0.0, 3000.0), ["alt", "gpt", "谷丙转氨酶", "丙氨酸氨基转移酶"], {}),
    "SBP": ("收缩压", "mmHg", (50.0, 260.0), ["sbp", "收缩压", "高压"], {}),
}

UNIT_ALIASES = {
    "mmol/l": "mmol/L", "mg/dl": "mg/dL", "%": "%", "g/l": "g/L", "g/dl": "g/dL",
    "umol/l": "μmol/L", "μmol/l": "μmol/L", "µmol/l": "μmol/L",
    "u/l": "U/L", "iu/l": "U/L", "mmhg": "mmHg",
    "10^9/l": "10^9/L", "×10^9/l": "10^9/L", "x10^9/l": "10^9/L", "10*9/l": "10^9/L", "g/l(wbc)": "10^9/L",
}

GENDER = {
    "男": "M", "男性": "M", "m": "M", "male": "M", "1": "M",
    "女": "F", "女性": "F", "f": "F", "female": "F", "2": "F",
    "未知": "U", "u": "U", "unknown": "U", "0": "U", "9": "U",
}

NULL_TOKENS = {"", "null", "none", "nan", "n/a", "na", "-", "--", "/", "无", "空", "（空）", "(空)"}

ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
ID_CHECK = "10X98765432"


def _norm_key(text: str) -> str:
    text = unicodedata.normalize("NFKC", str(text)).strip().lower()
    return re.sub(r"[\s_\-()（）\[\]【】:：/]", "", text)


def _build_index(pairs):
    index = {}
    for target, words in pairs:
        for w in words:
            index[_norm_key(w)] = target
    return index


HEADER_INDEX = _build_index(SYNONYMS.items())
ICD_INDEX = _build_index((code, words + [name, code]) for code, name, words in ICD10)
ICD_NAME = {code: name for code, name, _ in ICD10}
DEPT_INDEX = _build_index(DEPARTMENTS.items())
LAB_INDEX = _build_index((code, spec[3] + [spec[0], code]) for code, spec in LAB_ITEMS.items())


def id_card_valid(value: str) -> bool:
    if not re.fullmatch(r"\d{17}[\dX]", value or ""):
        return False
    total = sum(int(value[i]) * ID_WEIGHTS[i] for i in range(17))
    if ID_CHECK[total % 11] != value[17]:
        return False
    try:
        dt.date(int(value[6:10]), int(value[10:12]), int(value[12:14]))
    except ValueError:
        return False
    return True


def id_card_checksum(first17: str) -> str:
    return ID_CHECK[sum(int(first17[i]) * ID_WEIGHTS[i] for i in range(17)) % 11]


DATE_FORMATS = [
    "%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d", "%Y%m%d", "%Y年%m月%d日",
    "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M:%S", "%Y/%m/%d %H:%M",
    "%Y-%m-%dT%H:%M:%S", "%Y年%m月%d日 %H:%M",
]


def parse_date(value):
    """Return an ISO date string or None."""
    if value is None:
        return None
    if isinstance(value, dt.datetime):
        return value.date().isoformat()
    if isinstance(value, dt.date):
        return value.isoformat()
    text = str(value).strip()
    if not text:
        return None
    if re.fullmatch(r"\d{5}(\.\d+)?", text):  # Excel serial number
        serial = float(text)
        if 10000 < serial < 80000:
            return (dt.date(1899, 12, 30) + dt.timedelta(days=int(serial))).isoformat()
    for fmt in DATE_FORMATS:
        try:
            return dt.datetime.strptime(text, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def parse_number(text):
    try:
        number = float(str(text).strip())
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


def fmt_number(number: float) -> str:
    return f"{number:.2f}".rstrip("0").rstrip(".") if number != int(number) else str(int(number))


# --------------------------------------------------------------------------
# Synthetic sample data
# --------------------------------------------------------------------------

SAMPLE_HEADERS = ["病人ID", "姓名", "性别", "出生日期", "身份证号", "联系电话", "家庭住址", "就诊流水号",
                  "就诊时间", "科室名称", "诊断名称", "检验项目", "结果", "单位", "主治医生", "备注"]


def sample_dataset(rows: int = 240, seed: int = 20251113):
    """Synthetic, entirely fictitious records with deliberately injected defects."""
    rnd = random.Random(seed)
    surnames = "王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐"
    given = ["伟", "芳", "娜", "敏", "静", "磊", "洋", "艳", "勇", "军", "杰", "娟", "涛", "明", "超", "秀英", "桂英", "建华", "志强", "海燕", "丽华", "晓东"]
    regions = [("110105", "北京市朝阳区"), ("310104", "上海市徐汇区"), ("440305", "深圳市南山区"),
               ("330106", "杭州市西湖区"), ("510107", "成都市武侯区"), ("420106", "武汉市武昌区")]
    streets = ["建国路", "人民路", "解放大道", "科技园南路", "文三路", "长江路", "中山路"]
    depts = {
        "E11.9": ["内分泌科", "内分泌", "内分泌代谢科"], "I10": ["心内科", "心血管内科", "心内"],
        "I25.1": ["心内科", "心血管内科"], "I63.9": ["神经内科", "神内"], "J18.9": ["呼吸科", "呼吸内科"],
        "J44.9": ["呼吸与危重症医学科", "呼吸科"], "K29.7": ["消化科", "消化内科"], "N18.9": ["肾内科", "肾内"],
        "E78.5": ["心内科", "内分泌科"], "J06.9": ["全科", "门诊全科"], "B18.1": ["感染科", "肝病科"],
    }
    diag_words = {code: words for code, _, words in ICD10}
    labs_for = {"E11.9": ["GLU", "HbA1c"], "I10": ["SBP"], "I25.1": ["TC", "TG"], "I63.9": ["TC"],
                "J18.9": ["WBC"], "J44.9": ["WBC"], "K29.7": ["HGB"], "N18.9": ["CREA"], "E78.5": ["TC", "TG"],
                "J06.9": ["WBC"], "B18.1": ["ALT"]}
    lab_ranges = {"GLU": (4.2, 13.5), "HbA1c": (5.0, 10.5), "TC": (3.2, 7.5), "TG": (0.6, 4.5), "CREA": (55, 420),
                  "WBC": (3.8, 16.0), "HGB": (85, 165), "ALT": (8, 180), "SBP": (105, 185)}
    doctors = ["李医生", "王建国", "张丽", "陈志远", "刘芳", "周明"]

    patients = []
    for i in range(70):
        code, region = rnd.choice(regions)
        birth = dt.date(1940, 1, 1) + dt.timedelta(days=rnd.randint(0, 365 * 62))
        gender = rnd.choice("MF")
        seq = rnd.randint(10, 99) * 10 + (rnd.choice([1, 3, 5, 7, 9]) if gender == "M" else rnd.choice([0, 2, 4, 6, 8]))
        first17 = f"{code}{birth:%Y%m%d}{seq:03d}"
        patients.append({
            "pid": f"P{100000 + i * 37:06d}",
            "name": rnd.choice(surnames) + rnd.choice(given),
            "gender": gender, "birth": birth,
            "id": first17 + id_card_checksum(first17),
            "phone": f"1{rnd.choice('3456789')}{rnd.randint(0, 999999999):09d}",
            "addr": f"{region}{rnd.choice(streets)}{rnd.randint(1, 399)}号{rnd.randint(1, 30)}栋{rnd.randint(101, 2805)}室",
        })

    out = []
    for n in range(rows):
        p = rnd.choice(patients)
        code = rnd.choice(list(labs_for))
        item = rnd.choice(labs_for[code])
        lo, hi = lab_ranges[item]
        value = round(rnd.uniform(lo, hi), 1 if item not in ("CREA", "ALT", "SBP", "HGB") else 0)
        unit = LAB_ITEMS[item][1]
        item_text = rnd.choice(LAB_ITEMS[item][3] + [LAB_ITEMS[item][0]])
        if item in ("GLU", "TC") and rnd.random() < 0.18:  # legacy US units
            factor = LAB_ITEMS[item][4]["mg/dL"]
            value, unit = round(value / factor, 0), rnd.choice(["mg/dL", "mg/dl"])
        visit = dt.datetime(2024, 1, 1, 8) + dt.timedelta(days=rnd.randint(0, 640), minutes=rnd.randint(0, 600))
        gender_text = {"M": rnd.choice(["男", "男", "M", "1", "男性"]), "F": rnd.choice(["女", "女", "F", "2", "女性"])}[p["gender"]]
        birth_text = rnd.choice([f"{p['birth']:%Y-%m-%d}", f"{p['birth']:%Y/%m/%d}", f"{p['birth']:%Y%m%d}", f"{p['birth']:%Y年%m月%d日}"])
        row = {
            "病人ID": p["pid"], "姓名": p["name"], "性别": gender_text, "出生日期": birth_text,
            "身份证号": p["id"], "联系电话": p["phone"], "家庭住址": p["addr"],
            "就诊流水号": f"V{2024000000 + n * 7}", "就诊时间": rnd.choice([f"{visit:%Y-%m-%d %H:%M}", f"{visit:%Y/%m/%d %H:%M}", f"{visit:%Y-%m-%d}"]),
            "科室名称": rnd.choice(depts.get(code, ["全科"])), "诊断名称": rnd.choice(diag_words[code]),
            "检验项目": item_text, "结果": fmt_number(value) if isinstance(value, float) else str(value),
            "单位": rnd.choice([unit, unit.lower(), f" {unit}"]) if unit != "%" else "%",
            "主治医生": rnd.choice(doctors), "备注": rnd.choice(["", "", "", "复诊", "急诊", "体检"]),
        }
        r = rnd.random()
        # Inject realistic defects.
        if r < 0.03:
            row["病人ID"] = ""
        elif r < 0.06:
            row["身份证号"] = row["身份证号"][:17] + ("0" if row["身份证号"][17] != "0" else "1")
        elif r < 0.08:
            row["联系电话"] = row["联系电话"][:7]
        elif r < 0.10:
            row["就诊时间"] = "2023-02-30"
        elif r < 0.12:
            row["结果"] = rnd.choice(["阴性", "待复查", "---"])
        elif r < 0.14:
            row["结果"] = str(int(lab_ranges[item][1] * 30))
        elif r < 0.16:
            row["诊断名称"] = rnd.choice(["头晕待查", "腹痛原因待查", "乏力"])
        elif r < 0.18:
            row["就诊时间"] = f"{p['birth'].year - 1}-06-01"
        elif r < 0.20:
            row["性别"] = "女" if p["gender"] == "M" else "男"
        elif r < 0.22:
            row["姓名"] = "　" + row["姓名"] + " "
            row["病人ID"] = unicodedata.normalize("NFKC", row["病人ID"]).translate(str.maketrans("P0123456789", "Ｐ０１２３４５６７８９"))
        elif r < 0.24:
            row["单位"] = ""
        elif r < 0.26:
            row["出生日期"] = "NULL"
        out.append(row)
        if rnd.random() < 0.04:  # exact duplicate export rows
            out.append(dict(row))
    return SAMPLE_HEADERS, [[row[h] for h in SAMPLE_HEADERS] for row in out]


def sample_csv() -> str:
    headers, rows = sample_dataset()
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(headers)
    writer.writerows(rows)
    return buf.getvalue()


# --------------------------------------------------------------------------
# Job bookkeeping
# --------------------------------------------------------------------------

_jobs: dict[str, dict] = {}
_lock = threading.RLock()


def _now() -> str:
    return dt.datetime.now().isoformat(timespec="milliseconds")


def _snapshot(obj):
    return json.loads(json.dumps(obj, ensure_ascii=False, default=str))


def get_job(job_id: str):
    with _lock:
        job = _jobs.get(job_id)
        return None if job is None else _snapshot(job)


def list_jobs():
    with _lock:
        return [
            {k: j[k] for k in ("id", "file_name", "source", "status", "created_at", "duration_ms")} | {"score": j["summary"].get("score")}
            for j in sorted(_jobs.values(), key=lambda j: j["created_at"], reverse=True)
        ]


def read_artifact(job_id: str, name: str):
    with _lock:
        job = _jobs.get(job_id)
        artifact = None if job is None else next((a for a in job["artifacts"] if a["name"] == name), None)
    if artifact is None:
        return None
    path = Path(artifact["path"])
    data = path.read_bytes()
    return {"name": name, "path": str(path), "mime": artifact["mime"], "content_base64": base64.b64encode(data).decode()}


def create_job(file_name: str | None, data: bytes | None, use_sample: bool, lang: str = "zh",
               stage_delay_ms: int = 600, salt: str | None = None) -> str:
    job_id = dt.datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
    job = {
        "id": job_id,
        "file_name": "sample_medical_records.csv" if use_sample else (file_name or "upload.csv"),
        "source": "sample" if use_sample else "upload",
        "status": "queued",
        "created_at": _now(), "started_at": None, "ended_at": None, "duration_ms": None,
        "stages": [{
            "key": key, "status": "pending", "started_at": None, "ended_at": None, "duration_ms": None,
            "records_in": None, "records_out": None, "metrics": {}, "issues": [], "issue_counts": {},
            "samples": [], "detail": {},
        } for key in STAGES],
        "summary": {}, "artifacts": [], "logs": [], "error": None,
    }
    with _lock:
        _jobs[job_id] = job
        for old in sorted(_jobs.values(), key=lambda j: j["created_at"])[:-MAX_JOBS]:
            _jobs.pop(old["id"], None)
    runner = _Runner(job, data, use_sample, lang, max(0, min(int(stage_delay_ms), 5000)), salt)
    threading.Thread(target=runner.run, name=f"medpipe-{job_id}", daemon=True).start()
    return job_id


def _salt(explicit: str | None) -> bytes:
    raw = (explicit if explicit is not None else os.environ.get("MEDPIPE_SALT", "")).strip()
    if len(raw.encode("utf-8")) < 16:
        raise StageFailure("MEDPIPE_SALT_REQUIRED: per-tenant secret salt (>= 16 bytes) must be provided via MEDPIPE_SALT env or explicit parameter")
    return raw.encode("utf-8")


class StageFailure(Exception):
    pass


class _Runner:
    def __init__(self, job, data, use_sample, lang, delay_ms, salt):
        self.job, self.data, self.use_sample = job, data, use_sample
        self.lang, self.delay = lang, delay_ms / 1000.0
        self.salt_value = salt
        self.headers: list[str] = []
        self.rows: list[list] = []
        self.records: list[dict] = []
        self.quarantine: list[dict] = []
        self.mapping: dict[int, str] = {}

    # -- helpers -----------------------------------------------------------
    def L(self, zh: str, en: str) -> str:
        return zh if self.lang.startswith("zh") else en

    def log(self, stage: str, level: str, message: str):
        with _lock:
            self.job["logs"].append({"ts": _now(), "stage": stage, "level": level, "message": message})
            del self.job["logs"][:-500]

    def stage(self, key: str) -> dict:
        return self.job["stages"][STAGES.index(key)]

    def issue(self, st: dict, record: dict | None, field: str | None, rule: str, level: str, value=None):
        with _lock:
            st["issue_counts"][rule] = st["issue_counts"].get(rule, 0) + 1
            if len(st["issues"]) < MAX_ISSUES_PER_STAGE:
                st["issues"].append({
                    "row": record.get("_row") if record else None, "field": field, "rule": rule, "level": level,
                    "value": None if value is None else str(value)[:80],
                })
        if record is not None:
            record.setdefault("_issues", []).append({"rule": rule, "level": level, "field": field})

    def sample(self, st: dict, record: dict, changes: list):
        if changes and len(st["samples"]) < MAX_SAMPLES:
            st["samples"].append({"row": record.get("_row"), "changes": changes})

    # -- driver ------------------------------------------------------------
    def run(self):
        job = self.job
        job["status"], job["started_at"] = "running", _now()
        t0 = time.perf_counter()
        self.log("pipeline", "info", self.L(f"任务 {job['id']} 启动，数据源：{job['file_name']}",
                                            f"Job {job['id']} started, source: {job['file_name']}"))
        failed = False
        for key in STAGES:
            st = self.stage(key)
            if failed:
                st["status"] = "skipped"
                continue
            with _lock:
                st["status"], st["started_at"] = "running", _now()
            s0 = time.perf_counter()
            if self.delay:
                time.sleep(self.delay)
            try:
                getattr(self, f"stage_{key}")(st)
                levels = {i["level"] for i in st["issues"]} | ({"warn"} if st["detail"].get("warnings") else set())
                status = "warning" if levels & {"error", "warn"} else "done"
            except Exception as exc:  # noqa: BLE001 - stage failures are reported to the UI
                status, failed = "failed", True
                job["error"] = {"stage": key, "message": str(exc),
                                "trace": traceback.format_exc() if not isinstance(exc, StageFailure) else None}
                self.log(key, "error", str(exc))
            with _lock:
                st["status"], st["ended_at"] = status, _now()
                st["duration_ms"] = round((time.perf_counter() - s0) * 1000)
        with _lock:
            job["status"] = "failed" if failed else "succeeded"
            job["ended_at"] = _now()
            job["duration_ms"] = round((time.perf_counter() - t0) * 1000)
        self.log("pipeline", "error" if failed else "info",
                 self.L("任务失败" if failed else f"任务完成，用时 {job['duration_ms']} ms",
                        "Job failed" if failed else f"Job finished in {job['duration_ms']} ms"))

    # -- 1. ingest ---------------------------------------------------------
    def stage_ingest(self, st):
        metrics = {}
        if self.use_sample:
            self.headers, self.rows = sample_dataset()
            metrics.update(format="CSV", encoding="UTF-8", bytes=len(sample_csv().encode()))
            self.log("ingest", "info", self.L("加载内置合成示例数据（全部为虚构记录）", "Loaded the built-in synthetic sample (fictitious records)"))
        else:
            data = self.data or b""
            if not data:
                raise StageFailure(self.L("上传的文件为空", "The uploaded file is empty"))
            name = (self.job["file_name"] or "").lower()
            metrics["bytes"] = len(data)
            if name.endswith((".xlsx", ".xlsm")) or data[:2] == b"PK":
                self._read_xlsx(data, metrics)
            elif name.endswith(".xls"):
                raise StageFailure(self.L("暂不支持旧版 .xls，请另存为 .xlsx 或 CSV", "Legacy .xls is not supported; save as .xlsx or CSV"))
            else:
                self._read_csv(data, metrics)
        if not self.headers:
            raise StageFailure(self.L("没有找到表头", "No header row found"))
        width = len(self.headers)
        blank = 0
        rows = []
        for row in self.rows:
            row = list(row)[:width] + [None] * max(0, width - len(row))
            if all(v is None or str(v).strip() == "" for v in row):
                blank += 1
                continue
            rows.append(row)
        self.rows = rows
        if not rows:
            raise StageFailure(self.L("文件中没有数据行", "The file contains no data rows"))
        metrics.update(columns=width, rows=len(rows), blank_rows_skipped=blank)
        st["metrics"] = metrics
        st["records_out"] = len(rows)
        st["detail"] = {"headers": self.headers, "preview": [[_cell(v) for v in r] for r in rows[:5]]}
        self.log("ingest", "info", self.L(f"读取 {len(rows)} 行 × {width} 列，跳过空行 {blank}",
                                          f"Read {len(rows)} rows × {width} columns, skipped {blank} blank rows"))

    def _read_csv(self, data: bytes, metrics: dict):
        text = None
        for encoding in ("utf-8-sig", "gb18030", "latin-1"):
            try:
                text = data.decode(encoding)
                metrics["encoding"] = "UTF-8" if encoding == "utf-8-sig" else encoding.upper()
                break
            except UnicodeDecodeError:
                continue
        try:
            dialect = csv.Sniffer().sniff(text[:8192], delimiters=",\t;|")
            delimiter = dialect.delimiter
        except csv.Error:
            delimiter = ","
        reader = csv.reader(io.StringIO(text), delimiter=delimiter)
        rows = list(reader)
        metrics.update(format="CSV" if delimiter != "\t" else "TSV", delimiter=delimiter)
        if rows:
            self.headers = [str(h).strip() for h in rows[0]]
            self.rows = rows[1:]

    def _read_xlsx(self, data: bytes, metrics: dict):
        if len(data) > MAX_XLSX_BYTES:
            raise StageFailure(f"XLSX_SIZE_LIMIT: file size {len(data)} exceeds {MAX_XLSX_BYTES} bytes")
        try:
            import openpyxl
        except ImportError as exc:  # pragma: no cover
            raise StageFailure("openpyxl is required for Excel files") from exc
        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        ws = wb.worksheets[0]
        rows = []
        for idx, r in enumerate(ws.iter_rows(values_only=True)):
            if idx > MAX_XLSX_ROWS:
                wb.close()
                raise StageFailure(f"XLSX_ROW_LIMIT: workbook exceeds {MAX_XLSX_ROWS} rows")
            rows.append(list(r))
        wb.close()
        while rows and all(v is None or str(v).strip() == "" for v in rows[0]):
            rows.pop(0)
        metrics.update(format="Excel", sheet=ws.title, sheets=len(wb.sheetnames), encoding="—")
        if rows:
            self.headers = [str(h).strip() if h is not None else f"column_{i + 1}" for i, h in enumerate(rows[0])]
            self.rows = rows[1:]

    # -- 2. profile --------------------------------------------------------
    def stage_profile(self, st):
        columns = []
        total_null = 0
        warnings = []
        n = len(self.rows) or 1
        for i, header in enumerate(self.headers[:60]):
            values = [r[i] for r in self.rows]
            present = [v for v in values if v is not None and str(v).strip().lower() not in NULL_TOKENS]
            nulls = len(values) - len(present)
            total_null += nulls
            nums = sum(1 for v in present if parse_number(v) is not None)
            dates = sum(1 for v in present if not isinstance(v, (int, float)) and parse_date(v))
            kind = "empty" if not present else ("number" if nums >= 0.9 * len(present) else ("date" if dates >= 0.8 * len(present) else "text"))
            null_rate = round(nulls / n, 4)
            if null_rate > 0.3:
                warnings.append({"column": header, "rule": "high_null_rate", "value": null_rate})
            columns.append({
                "name": header, "type": kind, "null_rate": null_rate, "distinct": len({str(v) for v in present}),
                "samples": [_cell(v) for v in list(dict.fromkeys(str(v) for v in present))[:3]],
            })
        cells = n * len(self.headers)
        st["records_in"] = st["records_out"] = len(self.rows)
        st["metrics"] = {"columns": len(self.headers), "cells": cells, "null_cells": total_null,
                         "null_rate": round(total_null / cells, 4) if cells else 0}
        st["detail"] = {"columns": columns, "warnings": warnings}
        self.log("profile", "info", self.L(f"完成 {len(columns)} 列的数据探查，整体空值率 {st['metrics']['null_rate']:.1%}",
                                           f"Profiled {len(columns)} columns, overall null rate {st['metrics']['null_rate']:.1%}"))

    # -- 3. mapping --------------------------------------------------------
    def stage_mapping(self, st):
        used = {}
        result = []
        for i, header in enumerate(self.headers):
            key = _norm_key(header)
            target, method, confidence = HEADER_INDEX.get(key), "synonym", 1.0
            if target is not None and key == _norm_key(target):
                method = "exact"
            if target is None:
                for syn, tgt in sorted(HEADER_INDEX.items(), key=lambda kv: -len(kv[0])):
                    if len(syn) >= 2 and syn in key:
                        target, method, confidence = tgt, "fuzzy", 0.7
                        break
            if target is not None and target in used:
                result.append({"source": header, "target": None, "method": "conflict", "confidence": 0, "conflict_with": used[target]})
                continue
            if target is None:
                result.append({"source": header, "target": None, "method": "unmapped", "confidence": 0})
                continue
            used[target] = header
            self.mapping[i] = target
            result.append({"source": header, "target": target, "method": method, "confidence": confidence})
        missing = [f for f in FIELDS if f not in used and f != "icd10"]
        for i, row in enumerate(self.rows):
            rec = {"_row": i + 2}
            for col, target in self.mapping.items():
                rec[target] = row[col]
            for f in FIELDS:
                rec.setdefault(f, None)
            self.records.append(rec)
        warnings = [{"rule": "required_column_missing", "column": f} for f in REQUIRED if f in missing]
        st["records_in"] = len(self.rows)
        st["records_out"] = len(self.records)
        st["metrics"] = {"source_columns": len(self.headers), "mapped": len(self.mapping),
                         "unmapped": len(self.headers) - len(self.mapping),
                         "standard_coverage": round(len(used) / len(FIELDS), 4)}
        st["detail"] = {"mapping": result, "missing_fields": missing, "warnings": warnings}
        self.log("mapping", "warn" if warnings else "info",
                 self.L(f"映射 {len(self.mapping)}/{len(self.headers)} 列到标准模型，未映射：{', '.join(r['source'] for r in result if not r['target']) or '无'}",
                        f"Mapped {len(self.mapping)}/{len(self.headers)} columns; unmapped: {', '.join(r['source'] for r in result if not r['target']) or 'none'}"))

    # -- 4. cleaning -------------------------------------------------------
    def stage_cleaning(self, st):
        fixes = Counter()
        for rec in self.records:
            changes = []
            for f in FIELDS:
                raw = rec.get(f)
                before = _cell(raw)
                value = self._clean_value(f, raw, fixes)
                rec[f] = value
                if (before or "") != (value or ""):
                    changes.append({"field": f, "before": before, "after": value})
            self.sample(st, rec, changes)
        seen, unique = set(), []
        for rec in self.records:
            key = tuple(rec.get(f) for f in FIELDS)
            if key in seen:
                fixes["duplicates_removed"] += 1
                self.issue(st, rec, None, "duplicate_removed", "info")
                continue
            seen.add(key)
            unique.append(rec)
        st["records_in"] = len(self.records)
        self.records = unique
        st["records_out"] = len(unique)
        st["metrics"] = dict(fixes)
        self.log("cleaning", "info", self.L(
            f"清洗修正 {sum(v for k, v in fixes.items() if k != 'duplicates_removed')} 处，去除完全重复行 {fixes['duplicates_removed']} 条",
            f"Applied {sum(v for k, v in fixes.items() if k != 'duplicates_removed')} fixes, removed {fixes['duplicates_removed']} exact duplicates"))

    def _clean_value(self, field: str, raw, fixes: Counter):
        if raw is None:
            return None
        if field in ("birth_date", "visit_date") and isinstance(raw, (dt.date, dt.datetime)):
            fixes["date_normalized"] += 1
            return parse_date(raw)
        if isinstance(raw, float) and raw.is_integer() and field != "lab_value":
            raw = int(raw)
        text = str(raw)
        nfkc = unicodedata.normalize("NFKC", text)
        if nfkc != text:
            fixes["fullwidth_normalized"] += 1
        stripped = re.sub(r"\s+", "" if field in ("name", "patient_id", "id_card", "phone") else " ", nfkc).strip()
        if stripped != nfkc.strip() or nfkc != nfkc.strip():
            fixes["whitespace_trimmed"] += 1
        text = stripped
        if text.lower() in NULL_TOKENS:
            if text:
                fixes["null_token_normalized"] += 1
            return None
        if field == "gender":
            mapped = GENDER.get(text.lower())
            if mapped and mapped != text:
                fixes["gender_normalized"] += 1
            return mapped or text
        if field in ("birth_date", "visit_date"):
            iso = parse_date(text)
            if iso and iso != text:
                fixes["date_normalized"] += 1
            return iso or text
        if field == "phone":
            digits = re.sub(r"\D", "", text)
            if digits.startswith("86") and len(digits) == 13:
                digits = digits[2:]
            if digits != text:
                fixes["phone_normalized"] += 1
            return digits
        if field == "id_card":
            upper = text.upper()
            if upper != text:
                fixes["id_card_normalized"] += 1
            return upper
        if field == "lab_value":
            number = parse_number(text)
            return fmt_number(number) if number is not None else text
        return text

    # -- 5. standardize ----------------------------------------------------
    def stage_standardize(self, st):
        m = Counter()
        diag_counter = Counter()
        for rec in self.records:
            changes = []
            diag = rec.get("diagnosis")
            if diag:
                code = ICD_INDEX.get(_norm_key(diag))
                if code is None and re.fullmatch(r"[A-Z]\d{2}(\.\d{1,3})?", diag.upper()):
                    code = diag.upper() if diag.upper() in ICD_NAME else None
                if code:
                    std = ICD_NAME[code]
                    m["diagnosis_coded"] += 1
                    diag_counter[code] += 1
                    if std != diag:
                        m["diagnosis_renamed"] += 1
                        changes.append({"field": "diagnosis", "before": diag, "after": std})
                    rec["diagnosis"] = std
                    if rec.get("icd10") != code:
                        changes.append({"field": "icd10", "before": rec.get("icd10"), "after": code})
                    rec["icd10"] = code
                else:
                    m["diagnosis_uncoded"] += 1
            dept = rec.get("department")
            if dept:
                std = DEPT_INDEX.get(_norm_key(dept))
                if std and std != dept:
                    m["department_normalized"] += 1
                    changes.append({"field": "department", "before": dept, "after": std})
                    rec["department"] = std
            item = rec.get("lab_item")
            if item:
                code = LAB_INDEX.get(_norm_key(item))
                if code:
                    m["lab_item_coded"] += 1
                    if code != item:
                        changes.append({"field": "lab_item", "before": item, "after": code})
                    rec["lab_item"] = code
                    std_unit = LAB_ITEMS[code][1]
                    unit = rec.get("lab_unit")
                    canon = UNIT_ALIASES.get(unicodedata.normalize("NFKC", unit).strip().lower()) if unit else None
                    if not unit:
                        rec["lab_unit"] = std_unit
                        m["unit_filled"] += 1
                        changes.append({"field": "lab_unit", "before": None, "after": std_unit})
                    elif canon and canon != std_unit and canon in LAB_ITEMS[code][4]:
                        number = parse_number(rec.get("lab_value"))
                        if number is not None:
                            new = fmt_number(round(number * LAB_ITEMS[code][4][canon], 2))
                            changes.append({"field": "lab_value", "before": f"{rec['lab_value']} {unit}", "after": f"{new} {std_unit}"})
                            rec["lab_value"], rec["lab_unit"] = new, std_unit
                            m["unit_converted"] += 1
                    elif canon and canon != unit:
                        rec["lab_unit"] = canon
                        m["unit_normalized"] += 1
                        changes.append({"field": "lab_unit", "before": unit, "after": canon})
                else:
                    m["lab_item_uncoded"] += 1
            self.sample(st, rec, changes)
        st["records_in"] = st["records_out"] = len(self.records)
        st["metrics"] = dict(m)
        st["detail"] = {"top_diagnoses": [{"icd10": c, "name": ICD_NAME[c], "count": n} for c, n in diag_counter.most_common(10)],
                        "dictionaries": {"icd10": len(ICD10), "departments": len(DEPARTMENTS), "lab_items": len(LAB_ITEMS)}}
        self.log("standardize", "info", self.L(
            f"ICD-10 编码 {m['diagnosis_coded']} 条，未编码 {m['diagnosis_uncoded']} 条；单位换算 {m['unit_converted']} 条",
            f"ICD-10 coded {m['diagnosis_coded']}, uncoded {m['diagnosis_uncoded']}; unit conversions {m['unit_converted']}"))

    # -- 6. quality --------------------------------------------------------
    def stage_quality(self, st):
        today = dt.date.today()
        present_fields = [f for f in IMPORTANT if any(r.get(f) not in (None, "") for r in self.records) or f in REQUIRED]
        cells = filled = 0
        field_fill = {}
        dims_bad = {"validity": 0, "consistency": 0, "uniqueness": 0, "conformity": 0}
        seen_keys = set()
        passed, quarantined = [], []
        for rec in self.records:
            rec["_issues"] = []
            for f in present_fields:
                cells += 1
                ok = rec.get(f) not in (None, "")
                filled += ok
                field_fill.setdefault(f, [0, 0])
                field_fill[f][0] += ok
                field_fill[f][1] += 1
            for f in REQUIRED:
                if rec.get(f) in (None, ""):
                    self.issue(st, rec, f, "required_missing", "error")
            bad = Counter()
            birth = _as_date(rec.get("birth_date"))
            visit = _as_date(rec.get("visit_date"))
            if rec.get("visit_date") and visit is None:
                self.issue(st, rec, "visit_date", "date_invalid", "error", rec.get("visit_date")); bad["validity"] += 1
            if rec.get("birth_date") and birth is None:
                self.issue(st, rec, "birth_date", "date_invalid", "warn", rec.get("birth_date")); bad["validity"] += 1
            if visit and visit > today:
                self.issue(st, rec, "visit_date", "date_in_future", "error", rec.get("visit_date")); bad["validity"] += 1
            if birth and visit:
                if visit < birth:
                    self.issue(st, rec, "visit_date", "visit_before_birth", "error", f"{rec['birth_date']} > {rec['visit_date']}"); bad["consistency"] += 1
                else:
                    age = visit.year - birth.year - ((visit.month, visit.day) < (birth.month, birth.day))
                    rec["age"] = age
                    if age > 120:
                        self.issue(st, rec, "birth_date", "age_out_of_range", "warn", age); bad["validity"] += 1
            idc = rec.get("id_card")
            if idc:
                if not id_card_valid(idc):
                    self.issue(st, rec, "id_card", "id_card_invalid", "warn", idc); bad["validity"] += 1
                else:
                    id_birth = f"{idc[6:10]}-{idc[10:12]}-{idc[12:14]}"
                    if birth is None and not rec.get("birth_date"):
                        rec["birth_date"] = id_birth  # derive from ID card
                        birth = _as_date(id_birth)
                        self.issue(st, rec, "birth_date", "birth_derived_from_id", "info", id_birth)
                        if visit and visit >= birth:
                            rec["age"] = visit.year - birth.year - ((visit.month, visit.day) < (birth.month, birth.day))
                    elif birth and id_birth != birth.isoformat():
                        self.issue(st, rec, "birth_date", "birth_id_conflict", "warn", f"{rec['birth_date']} / {id_birth}"); bad["consistency"] += 1
                    id_gender = "M" if int(idc[16]) % 2 else "F"
                    if rec.get("gender") in ("M", "F") and rec["gender"] != id_gender:
                        self.issue(st, rec, "gender", "gender_id_conflict", "warn", f"{rec['gender']} / {id_gender}"); bad["consistency"] += 1
            if rec.get("gender") not in (None, "", "M", "F", "U"):
                self.issue(st, rec, "gender", "gender_invalid", "warn", rec.get("gender")); bad["validity"] += 1
            phone = rec.get("phone")
            if phone and not re.fullmatch(r"1[3-9]\d{9}|0\d{2,3}\d{7,8}", phone):
                self.issue(st, rec, "phone", "phone_invalid", "warn", phone); bad["validity"] += 1
            if rec.get("diagnosis") and not rec.get("icd10"):
                self.issue(st, rec, "diagnosis", "icd_unmapped", "warn", rec.get("diagnosis")); bad["conformity"] += 1
            item = rec.get("lab_item")
            if item:
                if item not in LAB_ITEMS:
                    self.issue(st, rec, "lab_item", "lab_item_unmapped", "warn", item); bad["conformity"] += 1
                value = rec.get("lab_value")
                number = parse_number(value) if value else None
                if value and number is None:
                    self.issue(st, rec, "lab_value", "lab_value_not_numeric", "error", value); bad["validity"] += 1
                elif number is not None and item in LAB_ITEMS:
                    lo, hi = LAB_ITEMS[item][2]
                    if not lo <= number <= hi:
                        self.issue(st, rec, "lab_value", "lab_value_out_of_range", "warn", f"{value} {rec.get('lab_unit') or ''}"); bad["validity"] += 1
                    if rec.get("lab_unit") and rec["lab_unit"] != LAB_ITEMS[item][1]:
                        self.issue(st, rec, "lab_unit", "unit_unrecognized", "warn", rec.get("lab_unit")); bad["conformity"] += 1
            key = (rec.get("patient_id"), rec.get("visit_date"), rec.get("lab_item"), rec.get("visit_id"))
            if rec.get("patient_id") and key in seen_keys:
                self.issue(st, rec, "patient_id", "duplicate_key", "error", "|".join(str(k) for k in key)); bad["uniqueness"] += 1
            seen_keys.add(key)
            for dim in dims_bad:
                dims_bad[dim] += 1 if bad[dim] else 0
            if any(i["level"] == "error" for i in rec["_issues"]):
                quarantined.append(rec)
            else:
                passed.append(rec)
        n = len(self.records) or 1
        dims = {
            "completeness": round(filled / cells, 4) if cells else 1.0,
            "validity": round(1 - dims_bad["validity"] / n, 4),
            "consistency": round(1 - dims_bad["consistency"] / n, 4),
            "uniqueness": round(1 - dims_bad["uniqueness"] / n, 4),
            "conformity": round(1 - dims_bad["conformity"] / n, 4),
        }
        weights = {"completeness": 0.25, "validity": 0.25, "consistency": 0.2, "uniqueness": 0.1, "conformity": 0.2}
        score = round(sum(dims[k] * w for k, w in weights.items()) * 100, 1)
        st["records_in"] = len(self.records)
        st["records_out"] = len(passed)
        self.records, self.quarantine = passed, quarantined
        counts = st["issue_counts"]
        levels = {}
        for i in st["issues"]:
            levels.setdefault(i["rule"], i["level"])
        st["metrics"] = {"rules": 17, "passed": len(passed), "quarantined": len(quarantined),
                         "errors": sum(c for r, c in counts.items() if levels.get(r) == "error"),
                         "warnings": sum(c for r, c in counts.items() if levels.get(r) == "warn"),
                         "score": score}
        st["detail"] = {
            "dimensions": dims, "weights": weights, "score": score,
            "rules": sorted(({"rule": r, "level": levels.get(r, "warn"), "count": c} for r, c in counts.items()), key=lambda x: -x["count"]),
            "field_completeness": {f: round(a / b, 4) for f, (a, b) in field_fill.items()},
        }
        self.job["summary"].update(score=score, dimensions=dims)
        self.log("quality", "warn" if quarantined else "info", self.L(
            f"质量评分 {score}；通过 {len(passed)} 条，隔离 {len(quarantined)} 条",
            f"Quality score {score}; {len(passed)} passed, {len(quarantined)} quarantined"))

    # -- 7. deidentify -----------------------------------------------------
    def stage_deidentify(self, st):
        salt = _salt(self.salt_value)
        m = Counter()
        for idx, rec in enumerate(self.records + self.quarantine):
            changes = []

            def put(field, value, counter):
                before = rec.get(field)
                if before in (None, "") or before == value:
                    return
                rec[field] = value
                m[counter] += 1
                changes.append({"field": field, "before": before, "after": value})

            if rec.get("patient_id"):
                put("patient_id", "PSN-" + hmac.new(salt, rec["patient_id"].encode(), hashlib.sha256).hexdigest()[:12].upper(), "pseudonymized")
            if rec.get("name"):
                put("name", _mask_name(rec["name"]), "name_masked")
            if rec.get("doctor"):
                put("doctor", _mask_name(rec["doctor"]), "doctor_masked")
            if rec.get("id_card"):
                v = rec["id_card"]
                put("id_card", v[:6] + "*" * max(0, len(v) - 10) + v[-4:] if len(v) > 10 else "*" * len(v), "id_card_masked")
            if rec.get("phone"):
                v = rec["phone"]
                put("phone", v[:3] + "****" + v[-4:] if len(v) >= 11 else "*" * len(v), "phone_masked")
            if rec.get("address"):
                put("address", _generalize_address(rec["address"]), "address_generalized")
            if rec.get("birth_date") and re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(rec["birth_date"])):
                put("birth_date", str(rec["birth_date"])[:4], "birth_date_generalized")
            if idx < len(self.records):
                self.sample(st, rec, changes)
        st["records_in"] = st["records_out"] = len(self.records)
        st["metrics"] = dict(m)
        st["detail"] = {"methods": [
            {"field": "patient_id", "method": "hmac_sha256_pseudonym"},
            {"field": "name", "method": "mask_keep_surname"},
            {"field": "doctor", "method": "mask_keep_surname"},
            {"field": "id_card", "method": "mask_keep_region_and_last4"},
            {"field": "phone", "method": "mask_middle4"},
            {"field": "address", "method": "generalize_to_district"},
            {"field": "birth_date", "method": "generalize_to_year"},
        ], "quarantine_included": len(self.quarantine)}
        self.log("deidentify", "info", self.L(
            f"脱敏 {sum(m.values())} 个字段值（含隔离区 {len(self.quarantine)} 条）",
            f"De-identified {sum(m.values())} values (including {len(self.quarantine)} quarantined rows)"))

    # -- 8. load -----------------------------------------------------------
    def stage_load(self, st):
        out = OUTPUT_DIR / self.job["id"]
        out.mkdir(parents=True, exist_ok=True)
        governed = out / "governed_records.csv"
        quarantine = out / "quarantine_records.csv"
        report = out / "quality_report.json"
        _write_csv(governed, OUTPUT_FIELDS + ["_source_row", "_warnings"], (
            [r.get(f) for f in OUTPUT_FIELDS] + [r["_row"], ";".join(sorted({i["rule"] for i in r.get("_issues", []) if i["level"] == "warn"}))]
            for r in self.records))
        _write_csv(quarantine, OUTPUT_FIELDS + ["_source_row", "_errors"], (
            [r.get(f) for f in OUTPUT_FIELDS] + [r["_row"], ";".join(sorted({i["rule"] for i in r.get("_issues", []) if i["level"] == "error"}))]
            for r in self.quarantine))
        db_path = OUTPUT_DIR / "medical_governed.db"
        with sqlite3.connect(db_path) as conn:
            cols = ", ".join(f'"{f}" TEXT' for f in OUTPUT_FIELDS)
            conn.execute(f'CREATE TABLE IF NOT EXISTS medical_records (job_id TEXT, source_row INTEGER, {cols}, loaded_at TEXT)')
            conn.execute("DELETE FROM medical_records WHERE job_id = ?", (self.job["id"],))
            placeholders = ", ".join("?" for _ in range(len(OUTPUT_FIELDS) + 3))
            now = _now()
            conn.executemany(f"INSERT INTO medical_records VALUES ({placeholders})", (
                [self.job["id"], r["_row"]] + [None if r.get(f) is None else str(r.get(f)) for f in OUTPUT_FIELDS] + [now]
                for r in self.records))
            total = conn.execute("SELECT COUNT(*) FROM medical_records").fetchone()[0]
        quality = self.stage("quality")
        summary = {
            "records_in": self.stage("ingest")["records_out"],
            "records_out": len(self.records),
            "quarantined": len(self.quarantine),
            "duplicates_removed": self.stage("cleaning")["metrics"].get("duplicates_removed", 0),
            "score": quality["detail"].get("score"),
            "dimensions": quality["detail"].get("dimensions"),
        }
        lineage = [{"stage": s["key"], "records_in": s["records_in"], "records_out": s["records_out"], "status": s["status"]}
                   for s in self.job["stages"][:-1]] + [{"stage": "load", "records_in": len(self.records), "records_out": len(self.records), "status": "running"}]
        report.write_text(json.dumps({
            "job_id": self.job["id"], "source": self.job["file_name"], "generated_at": _now(), "pipeline_version": VERSION,
            "summary": summary, "quality": quality["detail"], "lineage": lineage,
            "mapping": self.stage("mapping")["detail"].get("mapping"),
            "deidentification": self.stage("deidentify")["detail"].get("methods"),
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        artifacts = [
            {"name": governed.name, "path": str(governed), "rows": len(self.records), "bytes": governed.stat().st_size, "mime": "text/csv"},
            {"name": quarantine.name, "path": str(quarantine), "rows": len(self.quarantine), "bytes": quarantine.stat().st_size, "mime": "text/csv"},
            {"name": report.name, "path": str(report), "rows": None, "bytes": report.stat().st_size, "mime": "application/json"},
        ]
        with _lock:
            self.job["artifacts"] = artifacts
            self.job["summary"].update(summary)
        st["records_in"] = len(self.records) + len(self.quarantine)
        st["records_out"] = len(self.records)
        st["metrics"] = {"governed_rows": len(self.records), "quarantine_rows": len(self.quarantine),
                         "db_table": "medical_records", "db_total_rows": total, "files": len(artifacts)}
        st["detail"] = {"output_dir": str(out), "database": str(db_path), "lineage": lineage}
        self.log("load", "info", self.L(f"写入 {len(self.records)} 条到 SQLite 表 medical_records，输出目录 {out}",
                                        f"Loaded {len(self.records)} rows into SQLite table medical_records; output {out}"))


def _cell(value):
    if value is None:
        return None
    if isinstance(value, (dt.date, dt.datetime)):
        return value.isoformat()
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _as_date(value):
    if not value or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(value)):
        return None
    try:
        return dt.date.fromisoformat(str(value))
    except ValueError:
        return None


def _mask_name(name: str) -> str:
    name = str(name)
    if name.endswith("医生") and len(name) > 2:
        return name[0] + "医生"
    return name[0] + "*" * max(1, len(name) - 1)


def _generalize_address(addr: str) -> str:
    m = re.match(r"^(.*?(?:区|县|旗))", addr)
    if m and len(m.group(1)) < len(addr):
        return m.group(1) + "***"
    m = re.match(r"^(.*?市)", addr)
    return (m.group(1) if m else addr[:4]) + "***"


def _neutralize_csv_cell(v):
    if v is None:
        return ""
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return v
    s = str(v)
    if not s:
        return ""
    if s[0] in ("=", "+", "@", "\t", "\r") or (s[0] == "-" and not re.fullmatch(r"-\d+(?:\.\d+)?", s)):
        return "'" + s
    return s


def _write_csv(path: Path, header: list, rows):
    with path.open("w", newline="", encoding="utf-8-sig") as fh:
        writer = csv.writer(fh)
        writer.writerow([_neutralize_csv_cell(h) for h in header])
        for row in rows:
            writer.writerow([_neutralize_csv_cell(v) for v in row])


def run_job_sync(file_name: str | None, data: bytes | None, use_sample: bool, lang: str = "zh", salt: str | None = None) -> dict:
    global OUTPUT_DIR
    OUTPUT_DIR = _get_output_dir()
    _salt(salt)  # fail closed BEFORE creating job/directories
    job_id = dt.datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
    job = {
        "id": job_id,
        "file_name": "sample_medical_records.csv" if use_sample else (file_name or "upload.csv"),
        "source": "sample" if use_sample else "upload",
        "status": "queued",
        "created_at": _now(), "started_at": None, "ended_at": None, "duration_ms": None,
        "stages": [{
            "key": key, "status": "pending", "started_at": None, "ended_at": None, "duration_ms": None,
            "records_in": None, "records_out": None, "metrics": {}, "issues": [], "issue_counts": {},
            "samples": [], "detail": {},
        } for key in STAGES],
        "summary": {}, "artifacts": [], "logs": [], "error": None,
    }
    runner = _Runner(job, data, use_sample, lang, 0, salt)
    runner.run()
    return _snapshot(job)
