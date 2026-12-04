"""종목 분석기 - 로컬 서버 (화면 + 네이버 시세 중계 + OpenDART 공시 수집).

- web/ 폴더의 화면을 보여주고
- /api/quotes?codes=005930,000660 으로 네이버 증권 실시간 시세를 대신 받아옵니다
  (브라우저에서 바로 부르면 CORS 때문에 막혀서 서버가 중계).

실행:  python server.py   →  PC: http://localhost:8000
같은 와이파이의 휴대폰에서는 실행할 때 표시되는 http://192.168.x.x:8000 으로 접속.
"""
import json
import os
import socket
import sys
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import dart

ROOT = Path(__file__).resolve().parent / "web"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
NAVER = "https://polling.finance.naver.com/api/realtime/domestic/stock/"
BATCH = 60          # 한 번에 묻는 종목 수
CACHE_SEC = 8       # 같은 종목을 이 시간 안에 다시 묻으면 캐시 사용

_cache = {}         # code -> (fetched_at, quote)
_lock = threading.Lock()
_pool = ThreadPoolExecutor(max_workers=6)


def _num(s):
    if s is None:
        return None
    try:
        return float(str(s).replace(",", "").replace("+", ""))
    except ValueError:
        return None


def _parse(d):
    q = {
        "name": d.get("stockName"),
        "price": _num(d.get("closePrice")),
        "change": _num(d.get("compareToPreviousClosePrice")),
        "rate": _num(d.get("fluctuationsRatio")),
        "open": _num(d.get("openPrice")),
        "high": _num(d.get("highPrice")),
        "low": _num(d.get("lowPrice")),
        "volume": _num(d.get("accumulatedTradingVolume")),
        "status": d.get("marketStatus"),
        "tradedAt": d.get("localTradedAt"),
    }
    om = d.get("overMarketPriceInfo") or {}
    if om.get("overPrice"):
        q["over"] = {
            "session": om.get("tradingSessionType"),
            "status": om.get("overMarketStatus"),
            "price": _num(om.get("overPrice")),
            "change": _num(om.get("compareToPreviousClosePrice")),
            "rate": _num(om.get("fluctuationsRatio")),
        }
    return q


def _fetch_batch(codes):
    req = urllib.request.Request(NAVER + ",".join(codes), headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=10) as r:
        data = json.loads(r.read().decode("utf-8"))
    out = {}
    for d in data.get("datas", []):
        code = d.get("itemCode")
        if code:
            out[code] = _parse(d)
    return out


def get_quotes(codes):
    now = time.time()
    result, need = {}, []
    with _lock:
        for c in codes:
            hit = _cache.get(c)
            if hit and now - hit[0] < CACHE_SEC:
                result[c] = hit[1]
            else:
                need.append(c)
    batches = [need[i:i + BATCH] for i in range(0, len(need), BATCH)]
    errors = 0
    for fut in [_pool.submit(_fetch_batch, b) for b in batches]:
        try:
            got = fut.result()
        except Exception as e:  # 네트워크 오류 등: 해당 묶음만 건너뜀
            errors += 1
            print("시세 조회 실패:", e)
            continue
        with _lock:
            for c, q in got.items():
                _cache[c] = (now, q)
        result.update(got)
    return result, errors


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, fmt, *args):
        if "/api/" not in (args[0] if args else ""):
            return
        super().log_message(fmt, *args)

    def end_headers(self):
        if self.path.startswith("/data/") or self.path.endswith((".js", ".css", ".html", "/")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        qs = parse_qs(u.query)
        arg = lambda k, d=None: qs.get(k, [d])[0]
        if u.path == "/api/quotes":
            codes = arg("codes", "")
            codes = [c for c in dict.fromkeys(codes.split(",")) if c.isalnum() and len(c) == 6][:4000]
            quotes, errors = get_quotes(codes)
            return self._json({"ts": time.time(), "errors": errors, "quotes": quotes})
        if u.path == "/api/dart/status":
            return self._json(dart.status())
        if u.path == "/api/dart/feed":
            return self._json({"items": dart.feed(limit=int(arg("limit", "400")), since=arg("since"))})
        if u.path == "/api/dart/company":
            code = arg("code", "")
            try:
                return self._json({"items": dart.company_list(code)})
            except Exception as e:   # 키 없음·네트워크 오류: 보관분만이라도
                return self._json({"items": dart.feed(limit=1000, code=code), "error": str(e)})
        if u.path == "/api/dart/overlay":
            with dart.LOCK:
                return self._json({"overlay": dart.OVERLAY})
        super().do_GET()

    def do_POST(self):
        u = urlparse(self.path)
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n).decode("utf-8") or "{}") if n else {}
        except json.JSONDecodeError:
            body = {}
        if u.path == "/api/dart/key":
            if self.client_address[0] not in ("127.0.0.1", "::1"):
                return self._json({"ok": False, "error": "인증키는 서버가 실행 중인 PC에서만 바꿀 수 있어요"}, 403)
            try:
                dart.set_key(body.get("key"))
                return self._json({"ok": True})
            except Exception as e:
                return self._json({"ok": False, "error": str(e)}, 400)
        if u.path == "/api/dart/sync":
            dart.wake()
            return self._json({"ok": True})
        self.send_error(404)


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except OSError:
        return None
    finally:
        s.close()


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(errors="replace")
    except AttributeError:
        pass
    # 이미 켜진 서버가 응답하면 두 번째 창은 띄우지 않음
    # (Windows는 같은 포트에 서버 두 개가 뜰 수 있어 DART 호출이 두 배가 됨)
    try:
        socket.create_connection(("127.0.0.1", PORT), timeout=0.7).close()
        print(f"종목 분석기가 이미 켜져 있어요 → http://localhost:{PORT}")
        print("새로 켜려면 기존 검은 창을 먼저 닫으세요.")
        input("엔터를 누르면 닫힙니다...")
        sys.exit(1)
    except OSError:
        pass                      # 응답 없음 = 켜진 서버 없음 (방금 끈 포트의 TIME_WAIT는 재사용 허용)
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    dart.start()          # DART 공시 수집 (백그라운드) — 포트를 잡은 뒤에만 시작
    print(f"PC에서 열기:      http://localhost:{PORT}")
    ip = lan_ip()
    if ip:
        print(f"휴대폰에서 열기:  http://{ip}:{PORT}   (같은 와이파이)")
    print("끄려면 이 창에서 Ctrl+C")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
