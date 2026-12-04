"""DART 1회 실행 작업 (GitHub Actions용).

서버를 계속 켜 두는 대신, 몇 분마다 한 번씩 실행되어
  1) 새 공시 확인  2) 정기보고서 재무 받기  3) 화면이 읽을 JSON 만들기
를 하고 끝납니다. 상태는 DART_STATE_DIR(기본 data/) 폴더에 저장 → 워크플로가 data 브랜치에 올림.

환경변수
  DART_KEY          OpenDART 인증키 (GitHub Secrets)
  DART_STATE_DIR    상태·결과 폴더
  DART_MAX_SEC      이번 실행에서 재무 받기에 쓸 최대 시간(초, 기본 240)

화면용 결과 (DART_STATE_DIR/public/)
  status.json       수집 상태·호출 사용량
  feed-7d.json      최근 7일 공시 (첫 화면용, 가벼움)
  feed-all.json     보관 중인 전체 공시 (120일)
  overlay.json      정기보고서로 갱신된 재무
"""
import json
import os
import sys
import time
from datetime import timedelta

import dart

PUB = dart.DATA / "public"
PENDING = dart.DATA / "pending.json"
LOG = dart.DATA / "log.json"
MAX_SEC = int(os.environ.get("DART_MAX_SEC") or 240)


def main():
    t0 = time.time()
    dart.load_base()
    saved = dart._load(PENDING, {"jobs": [], "gaveup": []})
    gaveup = set(saved.get("gaveup") or [])
    dart.STATE["pending"] = saved.get("jobs") or []
    dart.STATE["log"] = dart._load(LOG, [])[-80:]
    dart.rebuild_overlay()

    err = None
    try:
        if not dart.dart.key:
            raise dart.DartError("NOKEY", "DART_KEY 비밀 설정이 없습니다")
        corp = dart.load_corp_codes()
        dart.poll_once()
        # 보관 중인 정기보고서 중 아직 반영 안 된 것 다시 확인 (API 호출 없음)
        for x in dart.DISCS["items"]:
            key = f'{x["stock_code"]}:{x["rcept_no"]}'
            if key not in gaveup:
                dart.queue_if_periodic(x)
        # 남은 시간·예산 안에서 재무 받기
        budget = dart.Budget.fin_per_cycle(300)
        done = 0
        while done < budget and time.time() - t0 < MAX_SEC:
            n = dart.process_pending(corp, limit=min(40, budget - done))
            if n == 0:
                break
            done += n
        dart.STATE["lastPoll"] = dart.now_kst().isoformat(timespec="seconds")
    except dart.DartError as e:
        err = str(e)
        dart.log("오류 " + err)
    except Exception as e:  # 네트워크 등 — 상태는 그대로 저장하고 다음 실행에 재시도
        err = f"{type(e).__name__}: {e}"
        dart.log("오류 " + err)

    # 포기한 작업 기억 (다시 큐에 넣지 않게)
    before = {f'{j["code"]}:{j["rcept_no"]}' for j in saved.get("jobs") or []}
    now = {f'{j["code"]}:{j["rcept_no"]}' for j in dart.STATE["pending"]}
    for j in saved.get("jobs") or []:
        k = f'{j["code"]}:{j["rcept_no"]}'
        if k not in now and j["period"] not in dart.FINREC.get(j["code"], {}):
            gaveup.add(k)
    dart._save(PENDING, {"jobs": dart.STATE["pending"], "gaveup": sorted(gaveup)[-3000:]})
    dart._save(LOG, dart.STATE["log"][-80:])

    # ---- 화면용 결과 ----
    PUB.mkdir(parents=True, exist_ok=True)
    items = dart.DISCS["items"]
    cut7 = (dart.now_kst().date() - timedelta(days=6)).strftime("%Y%m%d")
    dart._save(PUB / "feed-7d.json", {"items": [x for x in items if x["rcept_dt"] >= cut7]})
    dart._save(PUB / "feed-all.json", {"items": items})
    dart._save(PUB / "overlay.json", {"overlay": dart.OVERLAY})
    st = dart.status()
    st.update({
        "running": True, "lastError": err, "backfilled": bool(dart.DISCS.get("backfillDone")),
        "generated": dart.now_kst().isoformat(timespec="seconds"), "jobSec": round(time.time() - t0, 1),
        "mode": "github-actions",
    })
    dart._save(PUB / "status.json", st)
    print(f"[job] {time.time() - t0:.1f}s · 공시 {len(items)}건 · 재무 갱신 {len(dart.OVERLAY)}개사 · 대기 {len(dart.STATE['pending'])} · 오늘 호출 {dart.dart.calls_today}" + (f" · 오류 {err}" if err else ""))
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except AttributeError:
        pass
    sys.exit(main())
