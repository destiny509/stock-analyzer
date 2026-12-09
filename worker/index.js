/**
 * 종목 분석기 — Cloudflare Worker
 *
 *  GET  /quotes?codes=005930,000660   네이버 증권 실시간 시세 중계 (브라우저는 CORS 때문에 직접 못 부름)
 *  GET  /company?code=005930          한 회사의 최근 1년 DART 공시 (인증키를 숨기려고 Worker가 대신 호출, 30분 캐시)
 *  POST /sync                         DART 확인 작업(GitHub Actions)을 지금 실행 (1분에 1번까지)
 *  예약 실행(cron)                      5분마다 GitHub Actions를 깨움 (밤 22~06시는 15분마다)
 *
 * 비밀 설정:  DART_KEY (OpenDART 인증키), GH_TOKEN (GitHub 토큰: Actions 실행 권한)
 * 변수:      GH_REPO  ("destiny509/stock-analyzer"),  DATA_URL (data 브랜치 raw 주소)
 */

const NAVER = 'https://polling.finance.naver.com/api/realtime/domestic/stock/';
const BATCH = 60;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra } });

const num = (s) => {
  if (s === undefined || s === null || s === '') return null;
  const v = parseFloat(String(s).replace(/[,+]/g, ''));
  return Number.isFinite(v) ? v : null;
};

function parseQuote(d) {
  const q = {
    name: d.stockName,
    price: num(d.closePrice),
    change: num(d.compareToPreviousClosePrice),
    rate: num(d.fluctuationsRatio),
    open: num(d.openPrice),
    high: num(d.highPrice),
    low: num(d.lowPrice),
    volume: num(d.accumulatedTradingVolume),
    status: d.marketStatus,
    tradedAt: d.localTradedAt,
  };
  const om = d.overMarketPriceInfo || {};
  if (om.overPrice) {
    q.over = {
      session: om.tradingSessionType, status: om.overMarketStatus,
      price: num(om.overPrice), change: num(om.compareToPreviousClosePrice), rate: num(om.fluctuationsRatio),
    };
  }
  return q;
}

async function fetchBatch(codes, ctx) {
  const url = NAVER + codes.join(',');
  const cache = caches.default;
  const key = new Request('https://cache.local/q/' + codes.join(','));
  const hit = await cache.match(key);
  if (hit) return hit.json();
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error('naver ' + r.status);
  const data = await r.json();
  const out = {};
  for (const d of data.datas || []) if (d.itemCode) out[d.itemCode] = parseQuote(d);
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out), { headers: { 'Cache-Control': 'max-age=8' } })));
  return out;
}

async function quotes(url, ctx) {
  const codes = [...new Set((url.searchParams.get('codes') || '').split(','))].filter((c) => /^[0-9A-Z]{6}$/.test(c)).slice(0, 3000);
  const batches = [];
  for (let i = 0; i < codes.length; i += BATCH) batches.push(codes.slice(i, i + BATCH));
  let errors = 0;
  const results = await Promise.all(batches.map((b) => fetchBatch(b, ctx).catch(() => { errors++; return {}; })));
  return json({ ts: Date.now() / 1000, errors, quotes: Object.assign({}, ...results) });
}

/* ---------- 회사별 공시 ---------- */
async function corpMap(env, ctx) {
  const cache = caches.default;
  const key = new Request('https://cache.local/corpcode');
  const hit = await cache.match(key);
  if (hit) return hit.json();
  const r = await fetch(env.DATA_URL + 'corpcode.json');
  if (!r.ok) throw new Error('corpcode ' + r.status);
  const m = (await r.json()).map;
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(m), { headers: { 'Cache-Control': 'max-age=86400' } })));
  return m;
}

const slim = (x) => ({
  rcept_no: x.rcept_no, rcept_dt: x.rcept_dt, corp_name: x.corp_name, corp_code: x.corp_code,
  stock_code: x.stock_code, corp_cls: x.corp_cls, report_nm: x.report_nm, flr_nm: x.flr_nm, rm: x.rm,
});

async function company(url, env, ctx) {
  const code = url.searchParams.get('code') || '';
  if (!/^[0-9A-Z]{6}$/.test(code)) return json({ items: [], error: 'bad code' }, 400);
  if (!env.DART_KEY) return json({ items: [], error: 'DART_KEY 비밀 설정이 없습니다' });
  const cache = caches.default;
  const key = new Request('https://cache.local/company/' + code);
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, { headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });
  try {
    const cc = (await corpMap(env, ctx))[code];
    if (!cc) return json({ items: [] });
    const bgn = new Date(Date.now() - 365 * 864e5 + 9 * 36e5).toISOString().slice(0, 10).replace(/-/g, '');
    const items = [];
    for (let page = 1; page <= 3; page++) {   // 최대 300건 (호출 아끼기)
      const q = new URLSearchParams({ crtfc_key: env.DART_KEY, corp_code: cc, bgn_de: bgn, page_no: page, page_count: 100 });
      const j = await (await fetch('https://opendart.fss.or.kr/api/list.json?' + q)).json();
      if (j.status === '013') break;
      if (j.status !== '000') throw new Error(`[${j.status}] ${j.message}`);
      items.push(...(j.list || []).map(slim));
      if (page >= (+j.total_page || 1)) break;
    }
    const body = JSON.stringify({ items });
    ctx.waitUntil(cache.put(key, new Response(body, { headers: { 'Cache-Control': 'max-age=1800' } })));
    return new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });
  } catch (e) {
    // 오류 문구에 주소가 섞이면 인증키가 드러나므로 키·URL을 지움
    const msg = String(e.message || e).replace(/crtfc_key=[^&\s,]+/g, 'crtfc_key=***').replace(/https?:\/\/\S+/g, '').slice(0, 200);
    return json({ items: [], error: msg });
  }
}

/* ---------- 관심그룹 기기 간 동기화 ----------
 * 동기화 코드(기기에서 만든 무작위 32자)가 곧 열쇠. 코드를 아는 기기만 읽고 쓸 수 있음.
 * KV에는 코드의 SHA-256 값을 키로 저장 (저장소를 들여다봐도 코드는 안 보이게).
 * GET  /groups?k=코드  → { groups, updatedAt }   (없으면 { groups: null })
 * PUT  /groups?k=코드  ← { groups, updatedAt }
 */
async function syncKey(code) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('stock-analyzer:' + code));
  return 'g:' + [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function validGroups(gs) {
  return Array.isArray(gs) && gs.length <= 100 && gs.every((g) =>
    g && typeof g.id === 'string' && g.id.length <= 40 && typeof g.name === 'string' && g.name.length <= 40
    && Array.isArray(g.codes) && g.codes.length <= 3000 && g.codes.every((c) => /^[0-9A-Z]{6}$/.test(c)));
}
async function groups(req, url, env) {
  if (!env.SYNC) return json({ error: '동기화 저장소가 없습니다' }, 500);
  const code = url.searchParams.get('k') || '';
  if (!/^[A-Za-z0-9]{24,64}$/.test(code)) return json({ error: '동기화 코드 형식이 아닙니다' }, 400);
  const key = await syncKey(code);
  if (req.method === 'GET') {
    const v = await env.SYNC.get(key, 'json');
    return json(v || { groups: null, updatedAt: 0 }, 200, { 'Cache-Control': 'no-store' });
  }
  if (req.method === 'PUT') {
    const text = await req.text();
    if (text.length > 200000) return json({ error: '너무 큽니다' }, 413);
    let body;
    try { body = JSON.parse(text); } catch { return json({ error: 'JSON 형식 오류' }, 400); }
    if (!validGroups(body.groups) || !Number.isFinite(body.updatedAt)) return json({ error: '그룹 형식 오류' }, 400);
    const prev = await env.SYNC.get(key, 'json');
    if (prev && prev.updatedAt > body.updatedAt) return json({ ok: false, stale: true, ...prev });   // 더 새 버전이 이미 있음
    const doc = { groups: body.groups, updatedAt: body.updatedAt };
    await env.SYNC.put(key, JSON.stringify(doc));
    return json({ ok: true, updatedAt: doc.updatedAt });
  }
  return json({ error: 'method' }, 405);
}

/* ---------- GitHub Actions 깨우기 ---------- */
async function dispatch(env) {
  if (!env.GH_TOKEN || !env.GH_REPO) throw new Error('GH_TOKEN/GH_REPO 설정이 없습니다');
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json',
      'User-Agent': 'stock-analyzer-worker', 'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({ event_type: 'dart-poll' }),
  });
  if (r.status !== 204) throw new Error('github ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

async function sync(env, ctx) {
  const cache = caches.default;
  const key = new Request('https://cache.local/sync-lock');
  if (await cache.match(key)) return json({ ok: true, skipped: '1분 안에 이미 실행 요청됨' });
  await dispatch(env);
  ctx.waitUntil(cache.put(key, new Response('1', { headers: { 'Cache-Control': 'max-age=60' } })));
  return json({ ok: true });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    try {
      if (url.pathname === '/quotes') return await quotes(url, ctx);
      // OpenDART가 Cloudflare 발신 요청을 막아(오류 페이지로 돌려보냄) 사용 안 함 — 화면은 GitHub 수집분을 씀
      if (url.pathname === '/company') return json({ items: [], error: 'disabled' }, 410);
      if (url.pathname === '/sync' && req.method === 'POST') return await sync(env, ctx);
      if (url.pathname === '/groups') return await groups(req, url, env);
      if (url.pathname === '/') return json({ ok: true, service: 'stock-analyzer' });
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    const kst = new Date(event.scheduledTime + 9 * 36e5);
    const h = kst.getUTCHours(), m = kst.getUTCMinutes();
    const night = h >= 22 || h < 6;
    if (night && m % 15 >= 5) return;          // 밤에는 15분마다
    ctx.waitUntil(dispatch(env));
  },
};
