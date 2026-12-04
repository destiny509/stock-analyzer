"""OpenDART 연동: 공시 실시간 수집 + 정기보고서 재무 자동 갱신.

- 공시 목록: 몇 분마다 오늘 접수된 공시를 확인해 data/disclosures.json 에 쌓음
- 정기보고서(분기·반기·사업보고서, 기재정정 포함)가 들어오면 그 회사의 재무제표를
  fnlttSinglAcntAll API로 받아 data/fin_records.json 에 기록하고,
  엑셀 데이터(web/data/stocks.json) 위에 덮어쓴 결과(overlay)를 화면에 제공
- 산식은 엑셀 「기준 및 유의사항」과 같게:
    분기 실적 = 각 보고서의 3개월 수치, 4분기 = 연간 − 3분기 누적
    최근 4분기 지배주주순이익·영업CF·설비투자 = 직전 연간 − 전년 동기 누적 + 당기 누적
    최근 4분기 영업이익 = 최근 4개 분기 합,  ROE = 최근 4분기 지배순이익 ÷ 평균 지배지분(최근 분기말, 1년 전)

검증:  python dart.py verify 20     ← 26.3Q 보고서를 API로 받아 엑셀 값과 비교 (무작위 20개사)
"""
import io
import json
import os
import random
import re
import sys
import threading
import time
import traceback
import urllib.parse
import urllib.request
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ["DART_STATE_DIR"]).resolve() if os.environ.get("DART_STATE_DIR") else ROOT / "data"
STOCKS = ROOT / "web" / "data" / "stocks.json"
CONFIG = DATA / "config.json"
CORP = DATA / "corpcode.json"
DISC = DATA / "disclosures.json"
FIN = DATA / "fin_records.json"
API = "https://opendart.fss.or.kr/api/"
KST = timezone(timedelta(hours=9))

KEEP_DAYS = 120          # 공시 보관 기간
BACKFILL_DAYS = 45       # 처음 실행할 때 거슬러 받을 기간
REPRT = {1: "11013", 2: "11012", 3: "11014", 4: "11011"}   # 1Q, 반기, 3Q, 사업
PERIODIC = re.compile(r"(분기보고서|반기보고서|사업보고서)\s*\((\d{4})\.(\d{2})\)")
# 잠정실적 등 눈여겨볼 공시
HOT = re.compile(r"잠정|매출액또는손익구조|현금ㆍ현물배당|현금·현물배당|주식배당|자기주식|무상증자|유상증자|합병|분할|최대주주변경|단일판매|공급계약|감자|상장폐지|관리종목|거래정지")


def now_kst():
    return datetime.now(KST)


def _load(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def _save(path, obj):
    """원자적 저장. OneDrive 동기화가 파일을 잠깐 잡고 있으면 PermissionError가 나므로 재시도."""
    DATA.mkdir(exist_ok=True)
    text = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    tmp = path.with_name(path.name + f".{threading.get_ident()}.tmp")
    for i in range(8):
        try:
            tmp.write_text(text, encoding="utf-8")
            tmp.replace(path)
            return
        except PermissionError:
            time.sleep(0.25 * (i + 1))
    try:                                 # 마지막 수단: 직접 덮어쓰기
        path.write_text(text, encoding="utf-8")
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass


def isnum(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


class DartError(Exception):
    def __init__(self, status, message):
        super().__init__(f"[{status}] {message}")
        self.status = status


# ---------------------------------------------------------------- API
USAGE = DATA / "usage.json"
DEFAULT_LIMIT = 40000


class Budget:
    """하루 호출 한도 배분 (KST 자정에 초기화, 파일에 저장해 재시작·다른 프로세스와 공유).

    한도 40,000건 기준:
      - 안전 여유 2%          ~800   (한도 초과 시 키가 막히는 것을 방지)
      - 화면 조회용 예약      3,000   (종목조회의 1년치 공시 — 백그라운드는 못 씀)
      - 공시 목록 확인 예약   3,000   (1분 간격 × 하루 ≈ 1,000~2,000건)
      - 나머지 ≈ 33,000      재무제표 갱신 (정기보고서 마감일에 하루 2,000~3,000개사 × 1~2건 + 재시도)
    """
    LOCK = threading.Lock()

    @staticmethod
    def limit():
        try:
            return int(os.environ.get("DART_DAILY_LIMIT") or _load(CONFIG, {}).get("daily_limit") or DEFAULT_LIMIT)
        except (TypeError, ValueError):
            return DEFAULT_LIMIT

    @classmethod
    def usage(cls):
        u = _load(USAGE, {})
        today = now_kst().strftime("%Y-%m-%d")
        if u.get("date") != today:
            u = {"date": today, "total": 0, "by": {}}
        return u

    @classmethod
    def add(cls, cat):
        with cls.LOCK:
            u = cls.usage()
            u["total"] += 1
            u["by"][cat] = u["by"].get(cat, 0) + 1
            _save(USAGE, u)
            return u["total"]

    @classmethod
    def caps(cls):
        L = cls.limit()
        hard = int(L * 0.98)
        return {"limit": L, "hard": hard, "background": hard - 3000, "poll": 3000, "fin": hard - 3000 - 3000}

    @classmethod
    def allow(cls, cat):
        u, c = cls.usage(), cls.caps()
        if u["total"] >= c["hard"]:
            return False
        if cat in ("poll", "corp"):
            return u["total"] < c["background"]
        if cat == "fin":   # 공시 목록 확인용 몫은 남겨 둠
            used_fin = u["by"].get("fin", 0)
            return used_fin < c["fin"] and u["total"] < c["background"] - max(0, c["poll"] - u["by"].get("poll", 0))
        return True        # company(화면 조회)·verify: 안전 여유 전까지

    @classmethod
    def fin_per_cycle(cls, cycle_sec):
        """남은 재무 예산을 자정까지 남은 주기 수로 나눠 이번 주기 몫을 정함 (마감일 폭주 대비)."""
        u, c = cls.usage(), cls.caps()
        left = c["fin"] - u["by"].get("fin", 0)
        now = now_kst()
        midnight = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        cycles = max(1, (midnight - now).total_seconds() / cycle_sec)
        # 몰릴 땐 앞당겨 쓰되(×4), 한 주기 최대 400건
        return int(max(0, min(400, left / cycles * 4, left)))

    @classmethod
    def ratio(cls):
        return cls.usage()["total"] / cls.caps()["limit"]


class Dart:
    @property
    def key(self):
        # GitHub Actions 등에서는 환경변수(비밀 설정)로, PC에서는 data/config.json으로
        return (os.environ.get("DART_KEY") or _load(CONFIG, {}).get("dart_key") or "").strip()

    @property
    def calls_today(self):
        return Budget.usage()["total"]

    def get(self, endpoint, raw=False, _cat="other", **params):
        if not self.key:
            raise DartError("NOKEY", "OpenDART 인증키가 설정되지 않았습니다")
        if not Budget.allow(_cat):
            raise DartError("BUDGET", f"오늘 호출 예산({_cat}) 소진 — 자정(KST)에 다시 시작")
        Budget.add(_cat)
        q = urllib.parse.urlencode({"crtfc_key": self.key, **params})
        req = urllib.request.Request(API + endpoint + "?" + q, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            body = r.read()
        if raw:
            return body
        j = json.loads(body.decode("utf-8"))
        st = j.get("status")
        if st == "013":           # 조회된 데이터 없음
            return {"status": st, "list": []}
        if st != "000":
            raise DartError(st, j.get("message", ""))
        return j


dart = Dart()


# ---------------------------------------------------------------- 고유번호
def load_corp_codes(force=False):
    """종목코드 → DART 고유번호(corp_code). 일주일마다 새로 받음."""
    c = _load(CORP, {})
    fresh = c.get("fetched") and (time.time() - c["fetched"] < 7 * 86400)
    if c.get("map") and fresh and not force:
        return c["map"]
    body = dart.get("corpCode.xml", raw=True, _cat="corp")
    if body[:1] == b"{":
        j = json.loads(body.decode("utf-8"))
        raise DartError(j.get("status"), j.get("message"))
    with zipfile.ZipFile(io.BytesIO(body)) as z:
        xml = z.read(z.namelist()[0])
    m = {}
    for el in ET.fromstring(xml).iter("list"):
        sc = (el.findtext("stock_code") or "").strip()
        if sc:
            m[sc] = el.findtext("corp_code").strip()
    _save(CORP, {"fetched": time.time(), "map": m})
    return m


# ---------------------------------------------------------------- 재무제표 파싱
def _amt(row, field):
    v = (row.get(field) or "").replace(",", "").strip()
    if v in ("", "-"):
        return None
    try:
        return float(v) / 1e8           # 원 → 억원
    except ValueError:
        return None


# (account_id 후보, 계정명 후보(정확), 계정명 포함 패턴, 재무제표 구분)
ACCTS = {
    "rev": (["ifrs-full_Revenue"], ["매출액", "수익(매출액)", "영업수익", "매출", "수익"], None, ("IS", "CIS")),
    "op": (["dart_OperatingIncomeLoss"], ["영업이익", "영업이익(손실)", "영업손실"], r"^영업(이익|손실)", ("IS", "CIS")),
    "ni": (["ifrs-full_ProfitLoss"], ["당기순이익", "당기순이익(손실)", "분기순이익", "반기순이익", "분기순이익(손실)", "반기순이익(손실)", "당기순손실"], None, ("IS", "CIS")),
    "niO": (["ifrs-full_ProfitLossAttributableToOwnersOfParent"], [], r"지배기업.*(소유주|지분)|지배주주", ("IS", "CIS")),
    "niNC": (["ifrs-full_ProfitLossAttributableToNoncontrollingInterests"], [], r"비지배", ("IS", "CIS")),
    "liab": (["ifrs-full_Liabilities"], ["부채총계"], None, ("BS",)),
    "eq": (["ifrs-full_Equity"], ["자본총계"], None, ("BS",)),
    "eqO": (["ifrs-full_EquityAttributableToOwnersOfParent"], [], r"지배기업.*(소유주|지분)", ("BS",)),
    "ocf": (["ifrs-full_CashFlowsFromUsedInOperatingActivities"], ["영업활동현금흐름", "영업활동으로인한현금흐름"], r"^영업활동.*현금흐름", ("CF",)),
    "ppe": (["ifrs-full_PurchaseOfPropertyPlantAndEquipment"], ["유형자산의 취득", "유형자산의취득"], None, ("CF",)),
    "intg": (["ifrs-full_PurchaseOfIntangibleAssets"], ["무형자산의 취득", "무형자산의취득"], None, ("CF",)),
}


def _find(rows, key):
    ids, names, pat, sjs = ACCTS[key]
    cand = [r for r in rows if r.get("sj_div") in sjs]
    # 손익: IS가 있으면 IS 우선 (CIS는 포괄손익 항목이 섞임)
    cand.sort(key=lambda r: sjs.index(r.get("sj_div")))
    for i in ids:
        for r in cand:
            if r.get("account_id") == i:
                return r
    nm = lambda r: re.sub(r"\s+", "", r.get("account_nm") or "")
    for n in names:
        for r in cand:
            if nm(r) == n.replace(" ", ""):
                return r
    if pat:
        for r in cand:
            if re.search(pat, nm(r)):
                return r
    return None


def parse_statement(rows, q):
    """보고서 한 건 → 값 묶음(억원). q: 1~4 (4=사업보고서)."""
    out = {}
    for k in ("rev", "op", "ni", "niO", "niNC"):
        r = _find(rows, k)
        if not r:
            continue
        if q == 4:                      # 사업보고서: 당기 = 연간
            out[k + "_cum"] = _amt(r, "thstrm_amount")
            out[k + "_cumPrev"] = _amt(r, "frmtrm_amount")
        else:
            out[k + "_3m"] = _amt(r, "thstrm_amount")
            cum = _amt(r, "thstrm_add_amount")
            out[k + "_cum"] = cum if cum is not None else (out[k + "_3m"] if q == 1 else None)
            pc = _amt(r, "frmtrm_add_amount")
            out[k + "_cumPrev"] = pc if pc is not None else (_amt(r, "frmtrm_amount") if q == 1 else None)
    if "niO_cum" not in out and "ni_cum" in out:   # 지배주주순이익 계정이 없으면 당기순이익 − 비지배
        for sfx in ("_3m", "_cum", "_cumPrev"):
            if out.get("ni" + sfx) is not None:
                out["niO" + sfx] = out["ni" + sfx] - (out.get("niNC" + sfx) or 0)
    for k in ("liab", "eq", "eqO"):
        r = _find(rows, k)
        if r:
            out[k] = _amt(r, "thstrm_amount")
    if out.get("eqO") is None and out.get("eq") is not None:
        out["eqO"] = out["eq"]
    for k in ("ocf", "ppe", "intg"):    # 현금흐름표는 누적 수치
        r = _find(rows, k)
        if r:
            out[k + "_cum"] = _amt(r, "thstrm_amount")
            out[k + "_cumPrev"] = _amt(r, "frmtrm_amount")
    if out.get("ppe_cum") is not None or out.get("intg_cum") is not None:
        out["capex_cum"] = abs(out.get("ppe_cum") or 0) + abs(out.get("intg_cum") or 0)
        if out.get("ppe_cumPrev") is not None or out.get("intg_cumPrev") is not None:
            out["capex_cumPrev"] = abs(out.get("ppe_cumPrev") or 0) + abs(out.get("intg_cumPrev") or 0)
    return out


def fetch_statement(corp_code, year, q, basis, cat="fin"):
    """basis '연결'이면 CFS 먼저, 없으면 OFS."""
    order = ["CFS", "OFS"] if basis != "별도" else ["OFS", "CFS"]
    for fs in order:
        j = dart.get("fnlttSinglAcntAll.json", _cat=cat, corp_code=corp_code, bsns_year=str(year), reprt_code=REPRT[q], fs_div=fs)
        rows = j.get("list") or []
        if rows:
            return fs, parse_statement(rows, q)
    return None, None


# ---------------------------------------------------------------- 기간 라벨
def qlabel(year, q):
    return f"{year % 100:02d}.{q}Q"


def parse_qlabel(s):
    m = re.match(r"(\d{2})\.(\d)Q", s or "")
    return (2000 + int(m.group(1)), int(m.group(2))) if m else None


def next_q(y, q):
    return (y, q + 1) if q < 4 else (y + 1, 1)


def ylabel(year, q):
    return str(year) if q == 4 else f"{year}({q}Q누적)"


def period_of(report_nm):
    """'분기보고서 (2026.09)' → (2026, 3). 12월 결산 기준."""
    m = PERIODIC.search(report_nm or "")
    if not m:
        return None
    kind, y, mm = m.group(1), int(m.group(2)), int(m.group(3))
    # 보고서 종류와 기간 끝 월이 12월 결산과 맞아야 함 (예: 결산월이 다른 리츠의 「반기보고서 (2026.09)」는 제외)
    ok = {"분기보고서": (3, 9), "반기보고서": (6,), "사업보고서": (12,)}[kind]
    if mm not in ok:
        return None
    return (y, {3: 1, 6: 2, 9: 3, 12: 4}[mm])


# ---------------------------------------------------------------- overlay 계산
def _n(v):
    return v if isnum(v) else None


def build_overlay(base, records):
    """엑셀 종목 데이터(base) 위에 DART 기록(records: period → rec)을 시간 순으로 적용."""
    s = json.loads(json.dumps(base))           # 깊은 복사
    qL = list(s.get("qL") or DB_META["qLabels"])
    yL = list(s.get("yL") or DB_META["yLabels"])
    b = s.setdefault("b", {})
    y = s.setdefault("y", {})
    applied = []
    for per in sorted(records, key=lambda p: parse_qlabel(p)):
        rec = records[per]
        v = rec.get("v") or {}
        Y, Q = parse_qlabel(per)
        last = parse_qlabel(qL[-1])
        # ---- 분기 배열 위치 정하기 ----
        if per in qL:
            i = qL.index(per)
            is_new_latest = (i == len(qL) - 1)
            # 엑셀에 이미 값이 있고 정정공시가 아니면 엑셀 값을 우선
            if not rec.get("amend") and (isnum(s["qRev"][i]) or isnum(s["qOp"][i])):
                continue
        elif (Y, Q) == next_q(*last):
            for k in ("qRev", "qOp", "qNi", "qNiO", "qEq"):
                arr = s.get(k) or [None] * len(qL)
                s[k] = arr[1:] + [None]
            qL = qL[1:] + [per]
            i, is_new_latest = len(qL) - 1, True
        else:
            continue                             # 창 밖(너무 옛날이거나 중간이 빈 경우)
        # ---- 3개월 값 ----
        def q3(k):
            if Q != 4:
                return _n(v.get(k + "_3m"))
            # 4분기 = 연간 − 3분기 누적 (같은 해 1~3분기 합)
            ann = v.get(k + "_cum")
            prev = [qL.index(qlabel(Y, j)) if qlabel(Y, j) in qL else None for j in (1, 2, 3)]
            arrk = {"rev": "qRev", "op": "qOp", "ni": "qNi", "niO": "qNiO"}[k]
            vals = [s[arrk][j] if j is not None else None for j in prev]
            if isnum(ann) and all(isnum(x) for x in vals):
                return ann - sum(vals)
            return None
        for k, arrk in (("rev", "qRev"), ("op", "qOp"), ("ni", "qNi"), ("niO", "qNiO")):
            val = q3(k)
            if val is not None or rec.get("amend"):
                s[arrk][i] = val if val is not None else s[arrk][i]
        if isnum(v.get("eqO")):
            s["qEq"][i] = v["eqO"]
        # ---- 연간(누적) 열 ----
        yl = ylabel(Y, Q)
        yidx = None
        for j, lab in enumerate(yL):
            if lab == yl or lab.split("(")[0] == str(Y):
                yidx = j
        if yidx is None and str(Y) > yL[-1].split("(")[0]:
            for k in ("yRev", "yOp", "yNi"):
                s[k] = s[k][1:] + [None]
            for k in ("div", "ocf", "capex", "niO"):
                if k in y:
                    y[k] = y[k][1:] + [None]
            yL = yL[1:] + [yl]
            yidx = len(yL) - 1
        if yidx is not None:
            yL[yidx] = yl
            for k, arrk in (("rev", "yRev"), ("op", "yOp"), ("ni", "yNi")):
                if isnum(v.get(k + "_cum")):
                    s[arrk][yidx] = v[k + "_cum"]
            for k in ("ocf", "capex", "niO"):
                if isnum(v.get(k + "_cum")) and k in y:
                    y[k][yidx] = v[k + "_cum"]
        if not is_new_latest:
            applied.append({**rec.get("meta", {}), "period": per})
            continue
        # ---- 최근 4분기 지표 (최신 분기일 때만) ----
        prevFY = str(Y - 1)
        pidx = next((j for j, lab in enumerate(yL) if lab == prevFY), None)

        def ttm(k):
            if Q == 4:
                return _n(v.get(k + "_cum"))
            ann = y.get(k, [None] * len(yL))[pidx] if (pidx is not None and k in y) else None
            cur, pc = v.get(k + "_cum"), v.get(k + "_cumPrev")
            return ann - pc + cur if all(isnum(x) for x in (ann, pc, cur)) else None
        ni4q = ttm("niO")
        if ni4q is not None or "niO_cum" in v:
            b["ni4q"] = ni4q if ni4q is not None else "n/a"
        if isnum(v.get("eqO")):
            b["equity"] = v["eqO"]
        last4 = s["qOp"][-4:]
        b["op4q"] = sum(last4) if all(isnum(x) for x in last4) else "n/a"
        ocf4, cap4 = ttm("ocf"), ttm("capex")
        s["ocf4q"] = ocf4 if ocf4 is not None else "n/a"
        s["capex4q"] = cap4 if cap4 is not None else "n/a"
        if b.get("kind") == "일반":
            f = ocf4 - cap4 if (ocf4 is not None and cap4 is not None) else "n/a"
            s["fcf4q"] = b["fcf4q"] = f
        eq1y = s["qEq"][-5] if len(s["qEq"]) >= 5 else None
        eqn = s["qEq"][-1]
        if isnum(ni4q) and isnum(eqn) and isnum(eq1y) and eqn + eq1y > 0:
            s["roe"] = ni4q / ((eqn + eq1y) / 2)
        elif isnum(ni4q) and isnum(eqn) and eqn > 0:
            s["roe"] = ni4q / eqn
        if isnum(v.get("liab")) and isnum(v.get("eq")) and v["eq"] > 0:
            s["debt"] = v["liab"] / v["eq"]
        if b.get("bsBasis") is not None:
            b["bsBasis"] = f"{Y}-{ {1: '03', 2: '06', 3: '09', 4: '12'}[Q]}말 {'연결' if rec.get('meta', {}).get('fs') == 'CFS' else '별도'} (DART 자동)"
        applied.append({**rec.get("meta", {}), "period": per})
    if not applied:
        return None
    return {
        "qL": qL, "yL": yL,
        "qRev": s["qRev"], "qOp": s["qOp"], "qNi": s["qNi"], "qNiO": s.get("qNiO"), "qEq": s.get("qEq"),
        "yRev": s["yRev"], "yOp": s["yOp"], "yNi": s["yNi"], "y": y,
        "b": {k: b.get(k) for k in ("ni4q", "equity", "op4q", "fcf4q", "bsBasis")},
        "roe": s.get("roe"), "debt": s.get("debt"),
        "ocf4q": s.get("ocf4q"), "capex4q": s.get("capex4q"), "fcf4q": s.get("fcf4q"),
        "updates": applied,
    }


# ---------------------------------------------------------------- 상태
DB_META = {}
BASE = {}                 # code → stock (엑셀)
LOCK = threading.RLock()
STATE = {
    "running": False, "lastPoll": None, "lastError": None, "backfilled": False,
    "pending": [], "log": [],
}
DISCS = _load(DISC, {"items": [], "since": None})   # items: 최신순
FINREC = _load(FIN, {})                              # code → {period → rec}
OVERLAY = {}


def load_base():
    global DB_META
    d = json.loads(STOCKS.read_text(encoding="utf-8"))
    DB_META = {k: d[k] for k in ("qLabels", "yLabels", "latestQuarter", "generated")}
    BASE.clear()
    BASE.update({s["code"]: s for s in d["stocks"]})


def rebuild_overlay(code=None):
    codes = [code] if code else list(FINREC)
    for c in codes:
        if c in BASE and FINREC.get(c):
            ov = build_overlay(BASE[c], FINREC[c])
            if ov:
                OVERLAY[c] = ov
            else:
                OVERLAY.pop(c, None)


def log(msg):
    line = now_kst().strftime("%m-%d %H:%M:%S ") + msg
    print("[DART]", line)
    STATE["log"] = (STATE["log"] + [line])[-80:]


# ---------------------------------------------------------------- 공시 수집
def _slim(it):
    return {k: it.get(k) for k in ("rcept_no", "rcept_dt", "corp_name", "corp_code", "stock_code", "corp_cls", "report_nm", "flr_nm", "rm")}


def fetch_day_list(day, known):
    """해당 날짜 공시를 최신순으로 받다가 이미 아는 접수번호를 만나면 멈춤."""
    out, page = [], 1
    while True:
        j = dart.get("list.json", _cat="poll", bgn_de=day, end_de=day, page_no=page, page_count=100, sort="date", sort_mth="desc")
        items = j.get("list") or []
        stop = False
        for it in items:
            if it["rcept_no"] in known:
                stop = True
                break
            out.append(_slim(it))
        total = int(j.get("total_page") or 1)
        if stop or page >= total or not items:
            break
        page += 1
    return out


def _merge(new, today):
    with LOCK:
        items = sorted(new + DISCS["items"], key=lambda x: x["rcept_no"], reverse=True)
        cutoff = (today - timedelta(days=KEEP_DAYS)).strftime("%Y%m%d")
        DISCS["items"] = [x for x in items if x["rcept_dt"] >= cutoff]
        _save(DISC, DISCS)


def poll_once(days=None):
    known = {d["rcept_no"] for d in DISCS["items"]}
    today = now_kst().date()
    if days is None:
        if DISCS["items"] and DISCS.get("backfillDone"):
            days = [today]
            # 자정 직후 놓친 전날 공시 보완 (00~01시)
            if now_kst().hour < 1:
                days.append(today - timedelta(days=1))
        else:   # 처음 실행(또는 중간에 끊김): 이미 받은 날은 건너뛰며 거슬러 받기
            done = set(DISCS.get("backfillDays") or [])
            days = [today - timedelta(days=i) for i in range(BACKFILL_DAYS)]
            days = [d for d in days if d == today or d.strftime("%Y%m%d") not in done]
    total = 0
    for n, d in enumerate(days):
        got = fetch_day_list(d.strftime("%Y%m%d"), known)
        got = [x for x in got if x.get("stock_code") and x.get("corp_cls") in ("Y", "K")]   # 상장사만
        known |= {x["rcept_no"] for x in got}
        if len(days) > 1:
            STATE["backfillProgress"] = f"{n + 1}/{len(days)}일"
            DISCS.setdefault("backfillDays", []).append(d.strftime("%Y%m%d"))
        if got or len(days) > 1:
            _merge(got, today)                 # 하루치마다 저장 → 중간에 꺼져도 이어받기
        for x in got:
            queue_if_periodic(x)
        total += len(got)
    if len(days) > 1:
        with LOCK:
            DISCS["backfillDone"] = True
            DISCS["since"] = min(DISCS.get("backfillDays") or [today.strftime("%Y%m%d")])
            _save(DISC, DISCS)
    if total:
        log(f"새 공시 {total}건")
    return total


def queue_if_periodic(x):
    code = x.get("stock_code")
    per = period_of(x.get("report_nm"))
    if not per or code not in BASE:
        return
    base = BASE[code]
    if base.get("b", {}).get("fy") not in (12, None):
        return                                  # 12월 결산만 (엑셀 분기 표기 기준)
    if base.get("b", {}).get("cur") not in ("KRW", None):
        return
    label = qlabel(*per)
    qL = base.get("qL") or DB_META["qLabels"]
    first = parse_qlabel(qL[0])
    if per < first:
        return                                  # 표시 창(최근 8개 분기)보다 옛날 보고서 정정은 건너뜀
    rec = FINREC.get(code, {}).get(label)
    amend = "정정" in x["report_nm"]
    if rec and rec.get("meta", {}).get("rcept_no") >= x["rcept_no"]:
        return
    if not amend and not rec:
        # 엑셀에 이미 그 분기 값이 있으면 받을 필요 없음
        if label in qL:
            i = qL.index(label)
            if isnum(base["qOp"][i]) or isnum(base["qRev"][i]):
                return
    job = {"code": code, "period": label, "y": per[0], "q": per[1], "rcept_no": x["rcept_no"],
           "rcept_dt": x["rcept_dt"], "report_nm": x["report_nm"], "amend": amend, "tries": 0, "next": 0}
    with LOCK:
        if not any(p["code"] == code and p["period"] == label and p["rcept_no"] == x["rcept_no"] for p in STATE["pending"]):
            STATE["pending"].append(job)


def process_pending(corp_map, limit=40):
    """대기 중인 재무 갱신을 처리. 재무 API는 공시 직후엔 비어 있을 수 있어 재시도."""
    done = 0
    for job in list(STATE["pending"]):
        if done >= limit:
            break
        if job["next"] > time.time():
            continue
        cc = corp_map.get(job["code"])
        if not cc:
            STATE["pending"].remove(job)
            continue
        done += 1
        try:
            fs, v = fetch_statement(cc, job["y"], job["q"], BASE[job["code"]].get("basis"))
        except DartError as e:
            if e.status in ("020", "BUDGET", "NOKEY", "010", "011", "012", "901"):
                raise
            v = None
        job["tries"] += 1
        if not v:
            if job["tries"] >= 30:
                STATE["pending"].remove(job)
                log(f"{BASE[job['code']]['name']} {job['period']} 재무 API에 자료가 계속 없어 포기")
            else:
                job["next"] = time.time() + min(3600 * 3, 600 * job["tries"])
            continue
        rec = {"v": v, "amend": job["amend"], "meta": {
            "rcept_no": job["rcept_no"], "rcept_dt": job["rcept_dt"], "report_nm": job["report_nm"],
            "fs": fs, "fetched": now_kst().isoformat(timespec="seconds")}}
        with LOCK:
            FINREC.setdefault(job["code"], {})[job["period"]] = rec
            _save(FIN, FINREC)
            rebuild_overlay(job["code"])
            STATE["pending"].remove(job)
        log(f"재무 갱신: {BASE[job['code']]['name']} {job['period']} ({'연결' if fs == 'CFS' else '별도'})")
    return done


def poll_interval():
    """공시 확인 간격(초). 공시가 몰리는 낮엔 촘촘히, 밤엔 드물게. 예산을 많이 썼으면 늦춤."""
    h = now_kst().hour
    sec = 60 if 7 <= h < 20 else 180 if (6 <= h < 7 or 20 <= h < 22) else 900
    r = Budget.ratio()
    if r > 0.9:
        sec *= 5
    elif r > 0.75:
        sec *= 2
    return sec


def poller():
    STATE["running"] = True
    corp_map = None
    have_lock = False
    while True:
        wait = 60
        try:
            # 클라우드(GitHub Actions)가 수집 중이면 PC는 수집하지 않음 → data/config.json 에 "collect": false
            if _load(CONFIG, {}).get("collect") is False:
                STATE["lastError"] = "PC 수집 꺼짐 (클라우드가 수집 중) — data/config.json의 collect 설정"
                _wake.wait(300)
                _wake.clear()
                continue
            if not have_lock:
                have_lock = _single_instance()
                if not have_lock:     # 다른 프로세스가 수집 중 → 1분 뒤 다시 시도 (그쪽이 꺼지면 이어받음)
                    STATE["lastError"] = "다른 서버 창이 DART를 수집 중이라 이 창은 대기 중이에요"
                    _wake.wait(60)
                    _wake.clear()
                    continue
                if STATE["lastError"] and "수집 중" in STATE["lastError"]:
                    STATE["lastError"] = None
            if dart.key:
                if STATE["lastError"] and "인증키가 없습니다" in STATE["lastError"]:
                    STATE["lastError"] = None
                if corp_map is None:
                    corp_map = load_corp_codes()
                    log(f"고유번호 {len(corp_map)}개 준비")
                first = not STATE["backfilled"]
                poll_once()
                if first:
                    for x in DISCS["items"]:
                        queue_if_periodic(x)
                    STATE["backfilled"] = True
                    log(f"초기 확인 완료 (대기 중인 재무 갱신 {len(STATE['pending'])}건)")
                wait = poll_interval()
                process_pending(corp_map, Budget.fin_per_cycle(wait))
                STATE["lastPoll"] = now_kst().isoformat(timespec="seconds")
                STATE["lastError"] = None
            else:
                STATE["lastError"] = "OpenDART 인증키가 없습니다. 데이터 탭에서 입력하세요."
                wait = 10
        except DartError as e:
            STATE["lastError"] = str(e)
            log("오류 " + str(e))
            if e.status in ("020", "BUDGET"):     # 한도 초과: 자정까지 쉬되 10분마다 확인
                wait = 600
            elif e.status in ("010", "011", "012", "NOKEY"):
                wait, corp_map = 30, None
            else:
                wait = 300
        except Exception as e:  # 네트워크 등
            STATE["lastError"] = f"{type(e).__name__}: {e}"
            log("오류 " + STATE["lastError"])
            traceback.print_exc()
            wait = 120
        STATE["nextPollSec"] = wait
        _wake.wait(wait)
        _wake.clear()


_wake = threading.Event()


_lock_fh = None


def _single_instance():
    """DART 수집은 PC에서 한 프로세스만 (호출 한도 중복 소모 방지)."""
    global _lock_fh
    DATA.mkdir(exist_ok=True)
    _lock_fh = open(DATA / "poller.lock", "a+")
    try:
        if os.name == "nt":
            import msvcrt
            _lock_fh.seek(0)
            msvcrt.locking(_lock_fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(_lock_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        _lock_fh.close()
        _lock_fh = None
        return False


def start():
    load_base()
    rebuild_overlay()
    threading.Thread(target=poller, daemon=True).start()


def wake():
    _wake.set()


# ---------------------------------------------------------------- 화면용 조회
def feed(limit=300, code=None, since=None):
    with LOCK:
        items = DISCS["items"]
        if code:
            items = [x for x in items if x["stock_code"] == code]
        if since:
            items = [x for x in items if x["rcept_no"] > since]
        return items[:limit]


_company_cache = {}


def company_list(code, days=365):
    """한 회사의 최근 1년 공시. 보관분보다 오래된 건 API로 받아 30분 캐시."""
    hit = _company_cache.get(code)
    if hit and time.time() - hit[0] < 1800:
        older = hit[1]
    else:
        older = []
        cc = load_corp_codes().get(code)
        if cc:
            bgn = (now_kst().date() - timedelta(days=days)).strftime("%Y%m%d")
            page = 1
            while page <= 5:
                j = dart.get("list.json", _cat="company", corp_code=cc, bgn_de=bgn, page_no=page, page_count=100)
                older += [_slim(x) for x in j.get("list") or []]
                if page >= int(j.get("total_page") or 1):
                    break
                page += 1
        _company_cache[code] = (time.time(), older)
    mine = feed(limit=1000, code=code)
    seen = {x["rcept_no"] for x in mine}
    return sorted(mine + [x for x in older if x["rcept_no"] not in seen], key=lambda x: x["rcept_no"], reverse=True)


def status():
    return {
        "hasKey": bool(dart.key), "running": STATE["running"], "lastPoll": STATE["lastPoll"],
        "lastError": STATE["lastError"], "backfilled": STATE["backfilled"], "backfillProgress": STATE.get("backfillProgress"),
        "pending": len(STATE["pending"]), "pendingList": [{k: p[k] for k in ("code", "period", "report_nm", "tries")} for p in STATE["pending"][:30]],
        "disclosures": len(DISCS["items"]), "since": DISCS.get("since"),
        "updatedCompanies": len(OVERLAY), "callsToday": dart.calls_today, "budget": {**Budget.caps(), "usage": Budget.usage(), "finPerCycle": Budget.fin_per_cycle(STATE.get("nextPollSec") or 60), "pollSec": STATE.get("nextPollSec")}, "log": STATE["log"][-30:],
    }


def set_key(k):
    k = (k or "").strip()
    if not re.fullmatch(r"[0-9a-fA-F]{40}", k):
        raise ValueError("인증키는 40자리 영문·숫자입니다")
    cfg = _load(CONFIG, {})
    cfg["dart_key"] = k
    _save(CONFIG, cfg)
    load_corp_codes(force=True)          # 키가 맞는지 바로 확인
    wake()


# ---------------------------------------------------------------- 검증
def verify(n=20):
    """엑셀의 최근 분기(26.3Q 등)를 API로 다시 받아 엑셀 값과 비교."""
    load_base()
    cm = load_corp_codes()
    Y, Q = parse_qlabel(DB_META["latestQuarter"])
    pool = [s for s in BASE.values() if s["b"].get("fy") == 12 and s["b"].get("cur") == "KRW" and s["b"].get("kind") == "일반" and isnum(s["qOp"][-1])]
    random.seed(7)
    sample = random.sample(pool, min(n, len(pool)))
    fields = [("매출 3개월", "rev_3m", lambda s: s["qRev"][-1]), ("영업이익 3개월", "op_3m", lambda s: s["qOp"][-1]),
              ("순이익 3개월", "ni_3m", lambda s: s["qNi"][-1]), ("지배순이익 3개월", "niO_3m", lambda s: s["qNiO"][-1]),
              ("지배지분", "eqO", lambda s: s["qEq"][-1]), ("누적 지배순이익", "niO_cum", lambda s: s["b"].get("ni4q")),
              ]
    ok = tot = 0
    for s in sample:
        fs, v = fetch_statement(cm[s["code"]], Y, Q, s.get("basis"), cat="verify")
        if not v:
            print(f"{s['name']}: API 자료 없음")
            continue
        # 최근 4분기 지배순이익은 직전 연간 − 전년 동기 누적 + 당기 누적
        ann = s["y"]["niO"][DB_META["yLabels"].index(str(Y - 1))]
        ttm = ann - v["niO_cumPrev"] + v["niO_cum"] if all(isnum(x) for x in (ann, v.get("niO_cumPrev"), v.get("niO_cum"))) else None
        line = []
        for label, k, g in fields:
            a = ttm if k == "niO_cum" else v.get(k)
            e = g(s)
            if not (isnum(a) and isnum(e)):
                line.append(f"{label} ?({a},{e})")
                continue
            tot += 1
            good = abs(a - e) <= max(0.6, abs(e) * 0.003)
            ok += good
            if not good:
                line.append(f"{label} API {a:,.1f} vs 엑셀 {e:,.1f}")
        print(f"{s['name']:<14} {fs}  " + ("일치" if not line else " / ".join(line)))
    print(f"\n일치 {ok}/{tot} 항목 · API 호출 {dart.calls_today}회")


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except AttributeError:
        pass
    if len(sys.argv) >= 2 and sys.argv[1] == "verify":
        verify(int(sys.argv[2]) if len(sys.argv) > 2 else 20)
    else:
        print(__doc__)
