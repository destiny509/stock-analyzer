"""엑셀(한국주식통합파일.xlsx) → web/data/stocks.json 변환.

사용법:  python build_data.py "엑셀파일경로.xlsx"
엑셀을 새 분기 자료로 바꾼 뒤(엑셀에서 한 번 열고 저장해서 계산값이 들어간 상태) 다시 실행하면 됩니다.
"""
import json
import math
import sys
from datetime import datetime
from pathlib import Path

import openpyxl
from openpyxl.utils import column_index_from_string as ci

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "web" / "data" / "stocks.json"


def clean(v, nd=6):
    """숫자는 반올림, 문자열은 그대로, 빈 값은 None."""
    if v is None:
        return None
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
            return None
        if isinstance(v, int) or float(v).is_integer() and abs(v) > 1000:
            return int(v)
        return round(float(v), nd)
    s = str(v).strip()
    return s if s else None


def col(row, letter):
    i = ci(letter) - 1
    return row[i] if i < len(row) else None


def span(row, a, b):
    return [clean(row[i]) for i in range(ci(a) - 1, ci(b))]


def main(path):
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)

    # ---- 설정 ----
    cfg = {r[0]: r[1] for r in wb["설정"].iter_rows(min_row=4, max_row=19, values_only=True) if r[0]}
    latest_q = str(cfg.get("최근 분기 (DB_분기 머리글과 같은 표기)"))
    latest_y = str(cfg.get("최근 연도 (DB_연간 머리글과 같은 표기)"))
    price_note = str(cfg.get("수동 시세 기준일 (메모)") or "")
    req_return = float(cfg.get("요구수익률 (환원조정 PER용)") or 0.1)
    k_cap = float(cfg.get("k 상한 (유보이익 1원을 최대 몇 원으로 인정할지)") or 1)

    # ---- 요약: 계산된 값 ----
    ws = wb["요약"]
    rows = list(ws.iter_rows(min_row=4, values_only=True))
    hdr4, hdr5, data = rows[0], rows[1], rows[2:]
    q_labels = [str(x) for x in hdr5[ci("Q") - 1: ci("X")]]
    y_labels = [str(x) for x in hdr5[ci("AO") - 1: ci("AT")]]
    roe_labels = [str(x).replace("ROE ", "") for x in hdr4[ci("BP") - 1: ci("BT")]]

    # ---- 산출근거: 주가로 다시 계산할 때 필요한 기초값 (DB 행 순서) ----
    base = {}
    for r in wb["산출근거"].iter_rows(min_row=6, values_only=True):
        code = r[0]
        if not code:
            continue
        base[str(code).zfill(6)] = {
            "cur": clean(col(r, "D")),
            "kind": clean(col(r, "E")),
            "fy": clean(col(r, "F")),
            "price0": clean(col(r, "G")),
            "shares": clean(col(r, "H")),
            "ni4q": clean(col(r, "M")),
            "equity": clean(col(r, "N")),
            "netcash": clean(col(r, "Z")),
            "dps": clean(col(r, "AL")),
            "payoutApplied": clean(col(r, "AV")),
            "k": clean(col(r, "AW")),
            "op4q": clean(col(r, "AY")),
            "fcf4q": clean(col(r, "BJ")),
            "bsBasis": clean(col(r, "R")),
            "netcashItems": clean(col(r, "AA")),
            "div25": clean(col(r, "AD")),
            "buyback25": clean(col(r, "AT")),
        }

    # ---- DB_연간: 배당금 지급액, 영업CF, 설비투자 (최근 6개 연도) ----
    wsy = wb["DB_연간"]
    yrows = wsy.iter_rows(min_row=5, values_only=True)
    yhdr = next(yrows)
    ylabels_all = [str(x) for x in yhdr[ci("E") - 1: ci("N")]]
    end = ylabels_all.index(latest_y)
    sl = slice(end - 5, end + 1)
    annual_extra = {}
    for r in yrows:
        if not r[0]:
            continue
        annual_extra[str(r[0]).zfill(6)] = {
            "div": span(r, "AS", "BB")[sl],
            "ocf": span(r, "BM", "BV")[sl],
            "capex": span(r, "BW", "CF")[sl],
            "niO": span(r, "AI", "AR")[sl],     # 지배주주순이익(연간)
        }

    # ---- DB_분기: 지배주주순이익(3개월), 분기말 지배주주지분 (최근 8개 분기) ----
    # DART 자동 갱신 때 최근 4분기 순이익·ROE를 다시 계산하는 데 씀
    wsq = wb["DB_분기"]
    qrows = wsq.iter_rows(min_row=5, values_only=True)
    qhdr = next(qrows)
    qlabels_all = [str(x) for x in qhdr[ci("E") - 1: ci("AB")]]
    qend = qlabels_all.index(latest_q)
    qsl = slice(qend - 7, qend + 1)
    quarter_extra = {}
    for r in qrows:
        if not r[0]:
            continue
        quarter_extra[str(r[0]).zfill(6)] = {
            "qNiO": span(r, "BY", "CV")[qsl],
            "qEq": span(r, "CW", "DT")[qsl],
        }

    stocks = []
    for r in data:
        code = col(r, "C")
        if not code:
            continue
        code = str(code).zfill(6)
        s = {
            "code": code,
            "name": clean(col(r, "B")),
            "market": clean(col(r, "D")),
            "basis": clean(col(r, "E")),
            "fav": bool(col(r, "F")),
            "mcap": clean(col(r, "G")),
            "price": clean(col(r, "H")),
            "per": clean(col(r, "I")),
            "aper": clean(col(r, "J")),
            "payout": clean(col(r, "K")),
            "pbr": clean(col(r, "L")),
            "roe": clean(col(r, "M")),
            "evop": clean(col(r, "N")),
            "fcfy": clean(col(r, "O")),
            "roe5": clean(col(r, "P")),
            "qRev": span(r, "Q", "X"),
            "qOp": span(r, "Y", "AF"),
            "qNi": span(r, "AG", "AN"),
            "yRev": span(r, "AO", "AT"),
            "yOp": span(r, "AU", "AZ"),
            "yNi": span(r, "BA", "BF"),
            "debt": clean(col(r, "BG")),
            "netcash": clean(col(r, "BH")),
            "dy": clean(col(r, "BI")),
            "po25": clean(col(r, "BJ")),
            "po24": clean(col(r, "BK")),
            "ocf4q": clean(col(r, "BL")),
            "capex4q": clean(col(r, "BM")),
            "fcf4q": clean(col(r, "BN")),
            "fcf5": clean(col(r, "BO")),
            "yRoe": span(r, "BP", "BT"),
            "sector": clean(col(r, "BU")),
            "product": clean(col(r, "BV")),
            "returnNote": clean(col(r, "BW")),
            "note": clean(col(r, "BX")),
        }
        s["b"] = base.get(code, {})
        s["y"] = annual_extra.get(code, {})
        s.update(quarter_extra.get(code, {"qNiO": [None] * 8, "qEq": [None] * 8}))
        stocks.append(s)

    out = {
        "generated": datetime.now().isoformat(timespec="seconds"),
        "source": Path(path).name,
        "latestQuarter": latest_q,
        "latestYear": latest_y,
        "priceNote": price_note,
        "reqReturn": req_return,
        "kCap": k_cap,
        "qLabels": q_labels,
        "yLabels": y_labels,
        "roeLabels": roe_labels,
        "stocks": stocks,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"종목 {len(stocks)}개 → {OUT} ({OUT.stat().st_size/1e6:.1f} MB)")
    print("분기:", q_labels)
    print("연도:", y_labels, "| ROE:", roe_labels)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit('사용법: python build_data.py "엑셀파일.xlsx"')
    main(sys.argv[1])
