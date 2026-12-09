/* 종목 분석기 — 엑셀(한국주식통합파일) + 실시간 시세 + OpenDART 공시 */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const isNum = (v) => typeof v === 'number' && isFinite(v);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const getLS = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
const setLS = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

/* ---------- 상태 ---------- */
let DB = null;            // stocks.json
let BY = new Map();       // code -> stock
const Q = new Map();      // code -> 실시간 시세
let lastQuoteAt = null;
let curTab = 'scr';
let detCode = null;
let FAV = null;           // 관심종목 Set (모든 관심그룹의 합)
let GROUPS = [];          // 관심그룹 [{ id, name, codes: [] }]
let curGroup = '';        // 종목탐색에서 보는 그룹: '' 전체 종목, '*' 모든 관심, 그 밖엔 그룹 id
let DISC = [];            // 보관 중인 공시 (최신순)
let DART = null;          // 서버 DART 상태
let overlaySig = '';

/* ---------- 관심그룹 ---------- */
const gid = () => 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
function loadGroups() {
  const saved = getLS('groups', null);
  if (Array.isArray(saved) && saved.length) GROUPS = saved;
  else {   // 처음: 기존 관심종목(없으면 엑셀 관심 40선)을 「관심종목」 그룹으로
    const old = getLS('fav.codes', null) || DB.stocks.filter((s) => s.fav).map((s) => s.code);
    GROUPS = [{ id: gid(), name: '관심종목', codes: old }];
  }
  FAV = new Set(GROUPS.flatMap((g) => g.codes));
  curGroup = getLS('scr.group', '');
  if (curGroup && curGroup !== '*' && !GROUPS.some((g) => g.id === curGroup)) curGroup = '';
}
function saveGroups() {
  setLS('groups', GROUPS);
  FAV = new Set(GROUPS.flatMap((g) => g.codes));
  groupsUpdated = Date.now();
  setLS('groups.updated', groupsUpdated);
  schedulePush();
}

/* ---------- 관심그룹 기기 간 동기화 (Cloudflare Worker + KV) ----------
 * 동기화 코드를 아는 기기끼리 같은 관심그룹을 씀. 마지막에 바꾼 기기의 내용이 이김. */
let syncCode = getLS('sync.code', null);
let syncAt = getLS('sync.at', null);
let syncErr = null;
let groupsUpdated = getLS('groups.updated', 0);
const syncUrl = () => CFG.workerUrl + '/groups?k=' + syncCode;
function genSyncCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => abc[b % abc.length]).join('');
}
function applyRemote(doc) {
  GROUPS = doc.groups;
  groupsUpdated = doc.updatedAt;
  setLS('groups', GROUPS);
  setLS('groups.updated', groupsUpdated);
  FAV = new Set(GROUPS.flatMap((g) => g.codes));
  if (curGroup && curGroup !== '*' && !groupOf(curGroup)) { curGroup = ''; setLS('scr.group', ''); }
  if (DB) {
    afterGroupChange();
    $$('[data-fav]').forEach((b) => { const on = FAV.has(b.dataset.fav); b.classList.toggle('on', on); b.textContent = on ? '★' : '☆'; });
  }
}
function syncOk() { syncAt = Date.now(); setLS('sync.at', syncAt); syncErr = null; if (curTab === 'set') renderSyncPanel(); }
function syncFail(e) { syncErr = String(e.message || e); if (curTab === 'set') renderSyncPanel(); }
let pushTimer = null;
function schedulePush() {
  if (!syncCode) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushGroups, 1200);
}
async function pushGroups() {
  if (!syncCode) return;
  try {
    const r = await fetch(syncUrl(), { method: 'PUT', body: JSON.stringify({ groups: GROUPS, updatedAt: groupsUpdated }) });
    const j = await r.json();
    if (j.stale && j.groups) applyRemote(j);        // 다른 기기가 더 최근에 바꿈 → 그쪽 내용으로
    else if (!j.ok) throw new Error(j.error || r.status);
    syncOk();
  } catch (e) { syncFail(e); }
}
async function pullGroups() {
  if (!syncCode || document.hidden) return;
  try {
    const doc = await (await fetch(syncUrl(), { cache: 'no-store' })).json();
    if (doc.error) throw new Error(doc.error);
    if (!doc.groups) return pushGroups();            // 서버에 아직 없음 → 이 기기 내용 올림
    if (doc.updatedAt > groupsUpdated) applyRemote(doc);
    else if (doc.updatedAt < groupsUpdated) return pushGroups();
    syncOk();
  } catch (e) { syncFail(e); }
}
// 이름이 같은 그룹은 종목을 합치고, 없는 그룹은 더함
function mergeGroups(base, extra) {
  const out = base.map((g) => ({ ...g, codes: [...g.codes] }));
  for (const g of extra) {
    const same = out.find((x) => x.name === g.name);
    if (same) same.codes = [...new Set([...same.codes, ...g.codes])];
    else out.push({ ...g, codes: [...g.codes] });
  }
  return out;
}
async function joinSync(code) {
  syncCode = code; setLS('sync.code', code);
  try {
    const doc = await (await fetch(syncUrl(), { cache: 'no-store' })).json();
    if (doc.error) throw new Error(doc.error);
    if (doc.groups) {
      GROUPS = mergeGroups(doc.groups, GROUPS);
      saveGroups();
      applyRemote({ groups: GROUPS, updatedAt: groupsUpdated });
    }
    await pushGroups();
    toast('관심그룹 동기화를 연결했어요');
  } catch (e) { syncFail(e); }
}
async function enableSync() {
  syncCode = genSyncCode(); setLS('sync.code', syncCode);
  groupsUpdated = Date.now(); setLS('groups.updated', groupsUpdated);
  await pushGroups();
}
function disableSync() {
  syncCode = null; syncAt = null;
  try { localStorage.removeItem('sync.code'); localStorage.removeItem('sync.at'); } catch {}
  renderSyncPanel();
}
const syncLink = () => location.origin + location.pathname + '#sync=' + syncCode;
let qrLib = null;
function loadQr() {
  if (window.qrcode) return Promise.resolve();
  if (!qrLib) qrLib = new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js'; s.onload = ok; s.onerror = no; document.head.append(s); });
  return qrLib;
}
function renderSyncPanel() {
  const el = $('#syncBody');
  if (!el) return;
  if (!syncCode) {
    el.innerHTML = `<p class="muted small">켜면 이 기기의 관심그룹이 클라우드에 저장되고, 연결 링크로 다른 기기(휴대폰·PC)와 같은 그룹을 씁니다. 동기화 코드를 아는 기기만 볼 수 있어요.</p>
      <div class="row-gap wrap"><button class="btn primary" id="syncOn">이 기기에서 동기화 켜기</button></div>
      <div class="row-gap" style="margin-top:12px"><input id="syncJoinCode" placeholder="다른 기기의 동기화 코드 붙여넣기" style="flex:1" autocomplete="off"><button class="btn" id="syncJoin">연결</button></div>
      ${syncErr ? `<div class="hint down">${esc(syncErr)}</div>` : ''}`;
    return;
  }
  const when = syncAt ? new Date(syncAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '-';
  el.innerHTML = `<div class="sync-on">
      <div class="sync-qr" id="syncQr"></div>
      <div class="sync-info">
        <div><b>켜짐</b> · 마지막 동기화 ${esc(when)}${syncErr ? ` <span class="down small">(${esc(syncErr)})</span>` : ''}</div>
        <p class="muted small">다른 기기에서 아래 링크를 열거나 QR을 찍으면 연결돼요. 이 링크를 아는 사람은 관심그룹을 볼 수 있으니 남에게 보내지 마세요.</p>
        <div class="row-gap wrap"><button class="btn primary sm" id="syncCopy">연결 링크 복사</button><button class="btn sm" id="syncNow">지금 동기화</button><button class="btn sm" id="syncOff">이 기기 동기화 끄기</button></div>
      </div></div>`;
  loadQr().then(() => {
    const q = window.qrcode(0, 'M'); q.addData(syncLink()); q.make();
    const box = $('#syncQr'); if (box) box.innerHTML = q.createSvgTag({ cellSize: 3, margin: 2, scalable: true });
  }).catch(() => { const box = $('#syncQr'); if (box) box.remove(); });
}
document.addEventListener('click', async (e) => {
  const id = e.target.closest('button')?.id;
  if (id === 'syncOn') { await enableSync(); renderSyncPanel(); }
  else if (id === 'syncJoin') {
    let v = $('#syncJoinCode').value.trim();
    const m = v.match(/sync=([A-Za-z0-9]+)/); if (m) v = m[1];
    if (!/^[A-Za-z0-9]{24,64}$/.test(v)) { syncErr = '코드 형식이 맞지 않아요'; renderSyncPanel(); return; }
    await joinSync(v); renderSyncPanel(); renderSet();
  } else if (id === 'syncCopy') {
    try { await navigator.clipboard.writeText(syncLink()); toast('연결 링크를 복사했어요'); }
    catch { prompt('이 링크를 복사하세요', syncLink()); }
  } else if (id === 'syncNow') { await pullGroups(); renderSyncPanel(); }
  else if (id === 'syncOff') { if (confirm('이 기기의 동기화를 끌까요? (관심그룹은 이 기기에 그대로 남아요)')) disableSync(); }
});
const groupOf = (id) => GROUPS.find((g) => g.id === id);
const groupsHaving = (code) => GROUPS.filter((g) => g.codes.includes(code));
function inGroup(code, sel) {
  if (!sel) return true;
  if (sel === '*') return FAV.has(code);
  return !!groupOf(sel)?.codes.includes(code);
}
function newGroup(name) {
  name = String(name || '').trim().slice(0, 20);
  if (!name) return null;
  const g = { id: gid(), name, codes: [] };
  GROUPS.push(g);
  saveGroups();
  return g;
}
// 별·그룹 바꾼 뒤 화면 곳곳 갱신
function afterGroupChange(code) {
  if (code) $$(`[data-fav="${code}"]`).forEach((b) => { const on = FAV.has(code); b.classList.toggle('on', on); b.textContent = on ? '★' : '☆'; });
  updateDiscBadge();
  renderGroupChips();
  fillGroupSelect();
  if (curTab === 'scr' && curGroup) renderScr();
  if (curTab === 'disc' && $('#dGroup').value) renderDiscTab();
}
function renderGroupChips() {
  const el = $('#grpChips');
  if (!el) return;
  const chip = (id, label, n) => `<button class="chip ${curGroup === id ? 'on' : ''}" data-grp="${id}">${label}${n !== undefined ? `<span class="n">${n}</span>` : ''}</button>`;
  const cur = groupOf(curGroup);
  el.innerHTML = chip('', '전체 종목')
    + chip('*', '★ 모든 관심', FAV.size)
    + GROUPS.map((g) => chip(g.id, esc(g.name), g.codes.length)).join('')
    + `<button class="chip add" data-grpadd="1">+ 그룹</button>`
    + (cur ? `<span class="chip-tools"><button class="linkbtn" data-grpren="${cur.id}">이름 변경</button><button class="linkbtn" data-grpdel="${cur.id}">삭제</button></span>` : '');
  // 휴대폰에서 고른 칩이 화면 밖에 있으면 보이게 (가로 스크롤만)
  const on = el.querySelector('.chip.on');
  if (on) el.scrollLeft = Math.max(0, on.offsetLeft - el.offsetLeft - 12);
}
function fillGroupSelect() {
  const sel = $('#dGroup');
  if (!sel) return;
  const v = sel.value;
  sel.innerHTML = '<option value="">전체 회사</option><option value="*">★ 모든 관심그룹</option>'
    + GROUPS.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
  sel.value = [...sel.options].some((o) => o.value === v) ? v : '';
}

/* 별(☆)을 누르면 뜨는 그룹 선택 메뉴 */
let menuCode = null;
function openGroupMenu(code, anchor) {
  menuCode = code;
  const s = BY.get(code);
  const m = $('#grpMenu');
  m.innerHTML = `<div class="gm-head"><b>${esc(s?.name || code)}</b><span>관심그룹에 담기</span></div>
    <div class="gm-list">${GROUPS.map((g) => `<label class="gm-item"><input type="checkbox" data-gmid="${g.id}" ${g.codes.includes(code) ? 'checked' : ''}><span>${esc(g.name)}</span><span class="n">${g.codes.length}</span></label>`).join('')}</div>
    <form class="gm-new" id="gmNew"><input id="gmNewName" placeholder="새 그룹 이름" maxlength="20" autocomplete="off"><button class="btn sm primary">만들고 담기</button></form>`;
  m.hidden = false;
  const r = anchor.getBoundingClientRect();
  if (innerWidth > 760) {   // 컴퓨터: 별 옆에, 휴대폰: CSS로 아래에서 올라오는 시트
    m.style.left = Math.min(r.left, innerWidth - m.offsetWidth - 12) + 'px';
    const below = r.bottom + 6 + m.offsetHeight < innerHeight;
    m.style.top = (below ? r.bottom + 6 : Math.max(12, r.top - m.offsetHeight - 6)) + 'px';
  } else { m.style.left = ''; m.style.top = ''; }
}
function closeGroupMenu() { $('#grpMenu').hidden = true; menuCode = null; }
$('#grpMenu').addEventListener('change', (e) => {
  const id = e.target.dataset.gmid;
  const g = id && groupOf(id);
  if (!g || !menuCode) return;
  if (e.target.checked) { if (!g.codes.includes(menuCode)) g.codes.push(menuCode); }
  else g.codes = g.codes.filter((c) => c !== menuCode);
  saveGroups();
  afterGroupChange(menuCode);
  const n = e.target.closest('.gm-item').querySelector('.n'); if (n) n.textContent = g.codes.length;
});
$('#grpMenu').addEventListener('submit', (e) => {
  e.preventDefault();
  const g = newGroup($('#gmNewName').value);
  if (!g || !menuCode) return;
  g.codes.push(menuCode);
  saveGroups();
  const code = menuCode, anchor = document.querySelector(`[data-fav="${code}"]`);
  afterGroupChange(code);
  if (anchor) openGroupMenu(code, anchor); else closeGroupMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeGroupMenu(); });
document.addEventListener('pointerdown', (e) => {
  if (!$('#grpMenu').hidden && !e.target.closest('#grpMenu') && !e.target.closest('[data-fav]')) closeGroupMenu();
});

/* ---------- 데이터 출처: PC 서버(server.py) 또는 클라우드(Worker + GitHub) ---------- */
const CFG = window.APP_CONFIG || {};
const LOCAL = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname);
const bust = () => 't=' + Math.floor(Date.now() / 60000);   // raw.githubusercontent 캐시 회피 (1분 단위)
let feedAllLoaded = LOCAL;
const API = {
  quotes: (codes) => (LOCAL ? 'api/quotes?codes=' : CFG.workerUrl + '/quotes?codes=') + codes,
  status: () => (LOCAL ? 'api/dart/status' : CFG.dataUrl + 'status.json?' + bust()),
  feed: (since) => (LOCAL ? 'api/dart/feed?limit=20000' + (since ? '&since=' + since : '') : CFG.dataUrl + 'feed-7d.json?' + bust()),
  feedAll: () => CFG.dataUrl + 'feed-all.json?' + bust(),
  overlay: () => (LOCAL ? 'api/dart/overlay' : CFG.dataUrl + 'overlay.json?' + bust()),
  company: (code) => (LOCAL ? 'api/dart/company?code=' : CFG.workerUrl + '/company?code=') + code,
  sync: () => (LOCAL ? 'api/dart/sync' : CFG.workerUrl + '/sync'),
};

/* ---------- 숫자 표시 ---------- */
const fmt = {
  won(v) { return isNum(v) ? Math.round(v).toLocaleString('ko-KR') : '-'; },
  eok(v, d = 0) { return isNum(v) ? v.toLocaleString('ko-KR', { maximumFractionDigits: d, minimumFractionDigits: d }) : (v ?? '-'); },
  x(v) { return isNum(v) ? v.toFixed(1) : (v ?? '-'); },
  pct(v, d = 1) { return isNum(v) ? (v * 100).toFixed(d) + '%' : (v ?? '-'); },
  rate(v) { return isNum(v) ? (v > 0 ? '+' : '') + v.toFixed(2) + '%' : '-'; },
  signWon(v) { return isNum(v) ? (v > 0 ? '+' : '') + Math.round(v).toLocaleString('ko-KR') : '-'; },
};
const cls = (v) => (isNum(v) ? (v > 0 ? 'up' : v < 0 ? 'down' : '') : '');

/* ---------- 주가 기준 시점 ---------- */
// 엑셀 시세 메모 예: "2026-11-20 종가 (이투데이, 코스닥·코스피)"
const excelPriceDate = () => (DB.priceNote.match(/\d{4}-\d{2}-\d{2}/) || [''])[0];
// 네이버 시세: 장중이면 마지막 체결 시각, 아니면 그 거래일 종가
function priceBasis(q, short) {
  if (!q || !q.tradedAt) return short ? `엑셀 ${excelPriceDate().slice(5)}` : `엑셀 기준가 · ${excelPriceDate()} 종가`;
  const d = q.tradedAt.slice(0, 10), t = q.tradedAt.slice(11, 16);
  if (q.status === 'OPEN') return short ? `${t} 장중` : `${d} ${t} 기준 (장중, 네이버 증권)`;
  return short ? `${d.slice(5)} 종가` : `${d} 종가 기준 (네이버 증권)`;
}
// 화면 전체의 주가 기준: 받아온 시세 중 가장 많은 기준
function marketBasis(stocks) {
  const cnt = new Map();
  let excel = 0;
  for (const s of stocks) {
    const q = Q.get(s.code);
    if (!q || !q.tradedAt) { excel++; continue; }
    const k = priceBasis(q);
    cnt.set(k, (cnt.get(k) || 0) + 1);
  }
  const top = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!top) return `주가: ${priceBasis(null)}`;
  const why = fullDone ? '네이버 시세가 없는(거래정지·상장폐지 등)' : '시세를 아직 못 받은';
  return `주가: ${top[0]}` + (excel ? ` · ${why} ${excel.toLocaleString('ko-KR')}종목은 엑셀 ${excelPriceDate()} 종가` : '');
}
const ymd = (s) => (s && s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : s || '');
const dartUrl = (no) => `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${no}`;

/* ---------- 엑셀 산식으로 주가 연동 지표 다시 계산 (산출근거 시트) ---------- */
function recalc(s, price) {
  const b = s.b || {};
  const r = { price };
  r.mcap = isNum(price) && isNum(b.shares) ? price * b.shares / 1e8 : null;
  if (!isNum(r.mcap)) return { ...r, per: s.per, pbr: s.pbr, dy: s.dy, aper: s.aper, evop: s.evop, fcfy: s.fcfy, mcap: s.mcap };
  if (b.cur && b.cur !== 'KRW') { // 외화 재무제표: 엑셀처럼 주가 연동 지표는 산출하지 않음
    const na = 'n/a(외화)';
    return { ...r, per: na, pbr: na, dy: na, aper: na, evop: na, fcfy: na };
  }
  r.per = isNum(b.ni4q) ? (b.ni4q > 0 ? r.mcap / b.ni4q : '적자') : 'n/a';
  r.pbr = isNum(b.equity) && b.equity > 0 ? r.mcap / b.equity : 'n/a';
  r.dy = isNum(b.dps) ? b.dps / price : null;
  if (isNum(r.per)) {
    // 환원조정 PER: k = MIN(ROE ÷ 요구수익률, 상한) — ROE가 DART로 바뀌면 k도 다시 계산
    const k = s.dartUpd && isNum(s.roe) ? Math.max(0, Math.min(s.roe / DB.reqReturn, DB.kCap)) : (b.k ?? 0);
    const den = (b.payoutApplied ?? 0) + (1 - (b.payoutApplied ?? 0)) * k;
    r.aper = den > 0 ? r.per / den : '∞';
  } else r.aper = r.per;
  if (b.kind !== '일반') r.evop = 'n/a(금융)';
  else if (!isNum(b.op4q) || !isNum(b.netcash)) r.evop = 'n/a';
  else if (b.op4q <= 0) r.evop = '적자';
  else { const ev = r.mcap - b.netcash; r.evop = ev <= 0 ? '순현금>시총' : ev / b.op4q; }
  if (b.kind !== '일반') r.fcfy = 'n/a(금융)';
  else r.fcfy = isNum(b.fcf4q) ? b.fcf4q / r.mcap : 'n/a';
  return r;
}
const liveCache = new Map();
function live(s) {
  const q = Q.get(s.code);
  const price = q && isNum(q.price) ? q.price : s.price;
  const hit = liveCache.get(s.code);
  if (hit && hit.price === price) return hit;
  const r = { ...recalc(s, price), q };
  liveCache.set(s.code, r);
  return r;
}

/* ---------- 시세 ---------- */
async function fetchQuotes(codes) {
  codes = [...new Set(codes)].filter((c) => /^[0-9A-Z]{6}$/.test(c));
  if (!codes.length) return;
  let ok = false;
  for (let i = 0; i < codes.length; i += 500) {
    try {
      const res = await fetch(API.quotes(codes.slice(i, i + 500).join(',')));
      if (!res.ok) throw new Error(res.status);
      const j = await res.json();
      for (const [c, q] of Object.entries(j.quotes)) { q.prev = Q.get(c)?.price; Q.set(c, q); liveCache.delete(c); }
      ok = true;
    } catch (e) { console.warn('시세 실패', e); }
  }
  setLive(ok);
}
function setLive(ok) {
  const el = $('#live');
  if (!ok) { el.classList.add('err'); $('#liveText').textContent = location.protocol === 'file:' ? '서버 없이 열림' : '시세 연결 실패'; return; }
  lastQuoteAt = new Date();
  const open = [...Q.values()].some((q) => q.status === 'OPEN');
  el.classList.remove('err'); el.classList.toggle('open', open);
  $('#liveText').textContent = (open ? '장중 ' : '장마감 ') + lastQuoteAt.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
}
async function tick() {
  if (document.hidden || !DB) return;
  const codes = [...FAV];
  if (detCode) codes.push(detCode);
  if (!codes.length) codes.push('005930');
  await fetchQuotes(codes);
  if (curTab !== 'disc' && curTab !== 'set') renderCurrent();
}
let fullAt = 0, fullDone = false;
async function refreshAll(force) {
  if (!force && Date.now() - fullAt < 60000) return;
  fullAt = Date.now();
  const btn = $('#btnRefreshAll'); btn.disabled = true; btn.textContent = '갱신 중…';
  await fetchQuotes(DB.stocks.map((s) => s.code));
  fullDone = true;
  btn.disabled = false; btn.textContent = '전 종목 시세 갱신';
  if (curTab === 'scr') renderScr();
}

/* ---------- DART: 재무 자동 갱신(overlay) ---------- */
async function loadOverlay() {
  try {
    const j = await (await fetch(API.overlay())).json();
    const sig = JSON.stringify(Object.keys(j.overlay).map((c) => [c, j.overlay[c].updates.map((u) => u.rcept_no)]));
    if (sig === overlaySig) return false;
    overlaySig = sig;
    for (const [code, ov] of Object.entries(j.overlay)) {
      const s = BY.get(code);
      if (!s) continue;
      if (!s._base) s._base = { b: { ...s.b }, y: { ...s.y } };
      Object.assign(s, {
        qL: ov.qL, yL: ov.yL, qRev: ov.qRev, qOp: ov.qOp, qNi: ov.qNi, yRev: ov.yRev, yOp: ov.yOp, yNi: ov.yNi,
        roe: ov.roe ?? s.roe, debt: ov.debt ?? s.debt, ocf4q: ov.ocf4q, capex4q: ov.capex4q, fcf4q: ov.fcf4q ?? s.fcf4q,
        y: { ...s._base.y, ...ov.y }, b: { ...s._base.b, ...Object.fromEntries(Object.entries(ov.b).filter(([, v]) => v !== null && v !== undefined)) },
        dartUpd: ov.updates,
      });
      liveCache.delete(code);
    }
    return true;
  } catch { return false; }
}

/* ---------- DART: 공시 ---------- */
const HOT = /잠정|매출액또는손익구조|현금ㆍ현물배당|현금·현물배당|주식배당|자기주식|무상증자|유상증자|합병|분할|최대주주변경|단일판매|공급계약|감자|상장폐지|관리종목|거래정지/;
const PERF = /잠정|매출액또는손익구조/;
const PERIODIC = /(분기|반기|사업)보고서/;
function discKind(nm) { return PERF.test(nm) ? 'perf' : PERIODIC.test(nm) ? 'periodic' : HOT.test(nm) ? 'hot' : ''; }
function discTag(nm) {
  const k = discKind(nm);
  return k === 'perf' ? '<span class="tag hot">실적</span>' : k === 'periodic' ? '<span class="tag">정기</span>' : k === 'hot' ? '<span class="tag warn">주요</span>' : '';
}
let discByCode = new Map();
function indexDisc() {
  discByCode = new Map();
  for (const d of DISC) { if (!discByCode.has(d.stock_code)) discByCode.set(d.stock_code, []); discByCode.get(d.stock_code).push(d); }
}
// 공시 탭 배지: 마지막으로 공시 탭을 본 뒤에 새로 올라온 관심종목 공시 수 (오늘 것만)
function updateDiscBadge() {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }).replace(/-/g, '');
  const seen = getLS('disc.seen', '');
  const n = DISC.filter((d) => d.rcept_dt === today && FAV.has(d.stock_code) && d.rcept_no > seen).length;
  $('#discBadge').hidden = !n;
  $('#discBadge').textContent = n;
}
function markDiscSeen() {
  if (DISC[0]) setLS('disc.seen', DISC[0].rcept_no);
  updateDiscBadge();
}
async function loadDisc(first) {
  try {
    const since = DISC[0]?.rcept_no;
    const j = await (await fetch(API.feed(first ? null : since))).json();
    // 클라우드는 최근 7일 파일 전체를 받으므로 새 것만 골라냄
    const items = (j.items || []).filter((d) => first || !since || d.rcept_no > since);
    if (first) DISC = items;
    else if (items.length) {
      DISC = [...items, ...DISC];
      const mine = items.filter((d) => FAV.has(d.stock_code));
      for (const d of mine.slice(0, 5)) toast(`<b>${esc(d.corp_name)}</b> ${discTag(d.report_nm)}<br>${esc(d.report_nm)}`, dartUrl(d.rcept_no));
      const hot = items.filter((d) => !FAV.has(d.stock_code) && discKind(d.report_nm) === 'perf' && BY.has(d.stock_code));
      for (const d of hot.slice(0, 3)) toast(`<b>${esc(d.corp_name)}</b> ${discTag(d.report_nm)}<br>${esc(d.report_nm)}`, dartUrl(d.rcept_no));
    }
    indexDisc();
    if (curTab === 'disc' && !document.hidden) markDiscSeen();
    updateDiscBadge();
    return items.length;
  } catch { return 0; }
}
async function loadStatus() {
  try {
    DART = await (await fetch(API.status())).json();
  } catch { DART = null; }
  const dot = $('#dartDot'), t = $('#dartText');
  dot.className = 'dot dart ' + (!DART ? 'err' : !DART.hasKey ? 'warn' : DART.lastError ? 'err' : 'ok');
  t.textContent = !DART ? 'DART 연결 안 됨' : !DART.hasKey ? 'DART 키 필요' : DART.lastError ? 'DART 오류' : !DART.backfilled ? `DART 준비 중 ${DART.backfillProgress || ''}` : 'DART ' + (DART.lastPoll ? DART.lastPoll.slice(11, 16) : '');
}
async function dartCycle() {
  await loadStatus();
  const n = await loadDisc(false);
  const changed = await loadOverlay();
  if (n || changed) renderCurrent();
  else if (curTab === 'set') renderSet();
}

function toast(html, href) {
  const el = document.createElement(href ? 'a' : 'div');
  el.className = 'toast';
  el.innerHTML = html;
  if (href) { el.href = href; el.target = '_blank'; el.rel = 'noopener'; }
  $('#toasts').append(el);
  setTimeout(() => el.classList.add('out'), 9000);
  setTimeout(() => el.remove(), 9600);
}

/* ---------- 종목 찾기 ---------- */
function resolveStock(text) {
  text = String(text || '').trim();
  if (!text) return null;
  const m = text.match(/\(([0-9A-Z]{6})\)\s*$/) || text.match(/^([0-9A-Z]{6})$/);
  if (m) return BY.get(m[1]) || null;
  return DB.stocks.find((s) => s.name === text) || DB.stocks.find((s) => s.name.includes(text)) || null;
}
const starBtn = (code) => `<button class="starbtn ${FAV.has(code) ? 'on' : ''}" data-fav="${code}" title="관심종목">${FAV.has(code) ? '★' : '☆'}</button>`;

/* ---------- 차트 ---------- */
const charts = {};
function bars(id, labels, datasets, opts = {}) {
  const el = document.getElementById(id);
  if (!el) return;
  if (!window.Chart) { el.parentElement.innerHTML = '<p class="empty">차트 라이브러리를 불러오지 못했어요 (인터넷 연결 확인)</p>'; return; }
  const color = getComputedStyle(document.body).color;
  const data = { labels, datasets };
  if (charts[id] && charts[id].canvas === el) { charts[id].data = data; charts[id].update('none'); return; }
  charts[id]?.destroy();
  charts[id] = new Chart(el, {
    type: 'bar', data,
    options: {
      maintainAspectRatio: false,
      scales: {
        x: { ticks: { color }, grid: { display: false } },
        y: { ticks: { color, callback: (v) => v.toLocaleString('ko-KR') }, grid: { color: 'rgba(128,128,128,.15)' } },
        ...(opts.y2 ? { y2: { position: 'right', ticks: { color, callback: (v) => v.toLocaleString('ko-KR') }, grid: { display: false } } } : {}),
      },
      plugins: {
        legend: { display: datasets.length > 1, labels: { color, boxWidth: 10 } },
        tooltip: { callbacks: { label: (c) => ` ${c.dataset.label}: ${Number(c.raw).toLocaleString('ko-KR', { maximumFractionDigits: 1 })}억` } },
      },
    },
  });
}

/* ---------- 종목탐색 ---------- */
const SCR_COLS = [
  { k: 'name', t: '종목', l: true },
  { k: 'price', t: '주가' }, { k: 'rate', t: '등락률' }, { k: 'mcap', t: '시총(억)' },
  { k: 'per', t: 'PER' }, { k: 'aper', t: '조정PER' }, { k: 'pbr', t: 'PBR' }, { k: 'roe', t: 'ROE' },
  { k: 'dy', t: '배당수익률' }, { k: 'payout', t: '주주환원율' }, { k: 'evop', t: 'EV/영업이익' },
  { k: 'fcfy', t: 'FCF수익률' }, { k: 'debt', t: '부채비율' }, { k: 'roe5', t: 'ROE 5년' }, { k: 'disc', t: '최근 공시', l: true },
];
let scrSort = getLS('scr.sort', { k: 'mcap', asc: false }), scrPage = 0;
const PAGE = 100;
const daysAgo = (n) => new Date(Date.now() - n * 864e5).toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }).replace(/-/g, '');
function scrVal(s, k) {
  const L = live(s);
  switch (k) {
    case 'name': return s.name;
    case 'price': return L.price;
    case 'rate': return L.q?.rate ?? null;
    case 'mcap': case 'per': case 'aper': case 'pbr': case 'dy': case 'evop': case 'fcfy': return L[k];
    case 'disc': { const d = discByCode.get(s.code)?.[0]; return d ? +d.rcept_no : null; }
    default: return s[k];
  }
}
function scrFiltered() {
  const t = $('#fText').value.trim().toLowerCase();
  const mk = $('#fMarket').value, sec = $('#fSector').value;
  const per = parseFloat($('#fPer').value), pbr = parseFloat($('#fPbr').value);
  const roe = parseFloat($('#fRoe').value) / 100, dy = parseFloat($('#fDy').value) / 100;
  const upd = $('#fUpd').checked, nw = $('#fNew').checked;
  const d3 = daysAgo(2);
  return DB.stocks.filter((s) => {
    if (t && !(s.name.toLowerCase().includes(t) || s.code.includes(t) || (s.sector || '').includes(t) || (s.product || '').toLowerCase().includes(t))) return false;
    if (mk && s.market !== mk) return false;
    if (sec && s.sector !== sec) return false;
    if (!inGroup(s.code, curGroup)) return false;
    if (upd && !s.dartUpd) return false;
    if (nw && !((discByCode.get(s.code)?.[0]?.rcept_dt || '') >= d3)) return false;
    const L = live(s);
    if (!isNaN(per) && !(isNum(L.per) && L.per <= per)) return false;
    if (!isNaN(pbr) && !(isNum(L.pbr) && L.pbr <= pbr)) return false;
    if (!isNaN(roe) && !(isNum(s.roe) && s.roe >= roe)) return false;
    if (!isNaN(dy) && !(isNum(L.dy) && L.dy >= dy)) return false;
    return true;
  });
}
function renderScr() {
  const list = scrFiltered();
  const { k, asc } = scrSort;
  list.sort((a, b) => {
    const x = scrVal(a, k), y = scrVal(b, k);
    if (k === 'name') return asc ? x.localeCompare(y, 'ko') : y.localeCompare(x, 'ko');
    const nx = isNum(x), ny = isNum(y);
    if (!nx && !ny) return 0; if (!nx) return 1; if (!ny) return -1;
    return asc ? x - y : y - x;
  });
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  scrPage = Math.min(scrPage, pages - 1);
  const view = list.slice(scrPage * PAGE, scrPage * PAGE + PAGE);
  const gname = curGroup === '*' ? '★ 모든 관심' : groupOf(curGroup)?.name;
  $('#scrCount').innerHTML = `${gname ? esc(gname) + ' · ' : ''}종목 ${list.length.toLocaleString('ko-KR')}개 <small>${esc(marketBasis(list))}</small>`
    + (curGroup && !list.length && !$('#fText').value ? '<small>· 종목 옆 ☆를 눌러 이 그룹에 담으세요</small>' : '');
  const cell = (s, c) => {
    const L = live(s);
    switch (c.k) {
      case 'name': return `<td>${starBtn(s.code)}<button class="linkbtn name" data-det="${s.code}">${esc(s.name)}</button>${s.dartUpd ? '<span class="tag" title="DART 정기보고서로 자동 갱신">DART</span>' : ''}<span class="sub">${s.code} · ${esc(s.market)} · ${esc(s.sector || '')}</span></td>`;
      case 'price': return `<td>${fmt.won(L.price)}${L.q?.tradedAt ? '' : `<span class="sub" title="엑셀 기준가">${esc(priceBasis(null, true))}</span>`}</td>`;
      case 'rate': return `<td class="${cls(L.q?.rate)}">${fmt.rate(L.q?.rate)}</td>`;
      case 'mcap': return `<td>${fmt.eok(L.mcap)}</td>`;
      case 'per': case 'aper': case 'pbr': case 'evop': return `<td>${fmt.x(L[c.k])}</td>`;
      case 'dy': case 'fcfy': return `<td>${fmt.pct(L[c.k])}</td>`;
      case 'roe': case 'payout': case 'roe5': return `<td>${fmt.pct(s[c.k])}</td>`;
      case 'debt': return `<td>${fmt.pct(s.debt, 0)}</td>`;
      case 'disc': {
        const d = discByCode.get(s.code)?.[0];
        return d ? `<td class="l discc"><a href="${dartUrl(d.rcept_no)}" target="_blank" rel="noopener">${discTag(d.report_nm)}${esc(d.report_nm.slice(0, 22))}</a><span class="sub">${ymd(d.rcept_dt)}</span></td>` : '<td class="l muted">-</td>';
      }
    }
  };
  $('#scrTable').innerHTML = `<thead><tr>${SCR_COLS.map((c) => `<th data-sort="${c.k}" class="${c.l ? 'l' : ''} ${scrSort.k === c.k ? 'sorted' + (asc ? ' asc' : '') : ''}">${c.t}</th>`).join('')}</tr></thead>
    <tbody>${view.map((s) => `<tr>${SCR_COLS.map((c) => cell(s, c)).join('')}</tr>`).join('')}</tbody>`;
  const pg = [];
  for (let i = 0; i < pages; i++) if (pages <= 12 || i < 2 || i > pages - 3 || Math.abs(i - scrPage) <= 2) pg.push(i); else if (pg[pg.length - 1] !== '…') pg.push('…');
  $('#scrPager').innerHTML = pages > 1 ? pg.map((i) => i === '…' ? '<span class="muted">…</span>' : `<button class="btn sm ${i === scrPage ? 'on' : ''}" data-page="${i}">${i + 1}</button>`).join('') : '';
}
$('#scrTable').addEventListener('click', (e) => {
  const th = e.target.closest('th[data-sort]');
  if (!th) return;
  const k = th.dataset.sort;
  scrSort = scrSort.k === k ? { k, asc: !scrSort.asc } : { k, asc: k === 'name' || ['per', 'aper', 'pbr', 'evop', 'debt'].includes(k) };
  setLS('scr.sort', scrSort);
  scrPage = 0; renderScr();
});
$('#scrPager').addEventListener('click', (e) => { const b = e.target.closest('[data-page]'); if (b) { scrPage = +b.dataset.page; renderScr(); $('#tab-scr').scrollIntoView(); } });
let scrTimer;
$$('#tab-scr .filters input, #tab-scr .filters select').forEach((el) => el.addEventListener('input', () => { clearTimeout(scrTimer); scrTimer = setTimeout(() => { scrPage = 0; renderScr(); }, 150); }));
$('#fReset').addEventListener('click', () => { $$('#tab-scr .filters input').forEach((i) => (i.type === 'checkbox' ? (i.checked = false) : (i.value = ''))); $$('#tab-scr .filters select').forEach((s) => (s.value = '')); scrPage = 0; renderScr(); });
$('#btnRefreshAll').addEventListener('click', () => refreshAll(true));
// 휴대폰: 필터 접기/펼치기 (검색창·버튼 외 요소에 fx 표시)
$$('#tab-scr .filters > *').forEach((el) => { if (el.id !== 'fText' && el.id !== 'fToggle') el.classList.add('fx'); });
$('#fToggle').addEventListener('click', () => $('#tab-scr .filters').classList.toggle('open'));
function updateFilterCount() {
  const n = ['#fMarket', '#fSector', '#fPer', '#fPbr', '#fRoe', '#fDy'].filter((id) => $(id).value).length
    + ['#fUpd', '#fNew'].filter((id) => $(id).checked).length;
  $('#fCount').textContent = n || '';
}
$$('#tab-scr .filters input, #tab-scr .filters select').forEach((el) => el.addEventListener('input', updateFilterCount));
$('#fReset').addEventListener('click', updateFilterCount);

/* ---------- 종목조회 ---------- */
function growth(cur, prev) {
  if (!isNum(cur) || !isNum(prev)) return 'n/a';
  if (prev > 0) return cur < 0 ? '적전' : cur / prev - 1;
  if (prev < 0) return cur > 0 ? '흑전' : '적지';
  return 'n/a';
}
const margin = (a, b) => (isNum(a) && isNum(b) && b > 0 ? a / b : 'n/a');
let compDisc = { code: null, items: null, error: null };
// 클라우드: OpenDART가 Cloudflare에서 오는 요청을 막아서, GitHub Actions가 모은 보관분(최근 120일)에서 찾음
async function ensureFeedAll() {
  if (feedAllLoaded) return;
  feedAllLoaded = true;
  try {
    const j = await (await fetch(API.feedAll())).json();
    const seen = new Set(DISC.map((d) => d.rcept_no));
    DISC = [...DISC, ...(j.items || []).filter((d) => !seen.has(d.rcept_no))].sort((a, b) => (a.rcept_no < b.rcept_no ? 1 : -1));
    indexDisc();
  } catch { feedAllLoaded = false; }
}
async function loadCompanyDisc(code) {
  compDisc = { code, items: null, error: null };
  if (!LOCAL) {
    await ensureFeedAll();
    if (compDisc.code !== code) return;
    compDisc.items = discByCode.get(code) || [];
    if (curTab === 'det' && detCode === code) renderCompanyDisc();
    return;
  }
  try {
    const j = await (await fetch(API.company(code))).json();
    if (compDisc.code !== code) return;
    compDisc.items = j.items || []; compDisc.error = j.error || null;
  } catch (e) { compDisc.items = discByCode.get(code) || []; compDisc.error = String(e); }
  if (curTab === 'det' && detCode === code) renderCompanyDisc();
}
function renderCompanyDisc() {
  const el = $('#compDisc');
  if (!el) return;
  if (!compDisc.items) { el.innerHTML = '<p class="muted">공시를 불러오는 중…</p>'; return; }
  const items = compDisc.items;
  el.innerHTML = (LOCAL && compDisc.error && !DART?.hasKey ? '<p class="muted small">OpenDART 인증키를 넣으면 1년치 공시를 볼 수 있어요 (데이터 탭).</p>' : '') +
    (items.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th class="l">접수일</th><th class="l">보고서명</th><th class="l">제출인</th></tr></thead><tbody>
    ${items.slice(0, 60).map((d) => `<tr><td class="l">${ymd(d.rcept_dt)}</td><td class="l">${discTag(d.report_nm)}<a href="${dartUrl(d.rcept_no)}" target="_blank" rel="noopener">${esc(d.report_nm)}</a></td><td class="l muted">${esc(d.flr_nm || '')}</td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted">공시가 없어요.</p>');
}
function showDetail(code, keepDisc) {
  const s = BY.get(code);
  detCode = code;
  const body = $('#detBody');
  if (!s) {
    body.innerHTML = `<div class="panel empty">${code ? `엑셀 DB에 없는 종목이에요 (${esc(code)}). ETF·우선주·리츠 등은 재무 요약 대상이 아닙니다.` : '종목명이나 코드를 입력하세요.'}</div>`;
    return;
  }
  setLS('det.code', code);
  $('#detSearch').value = `${s.name} (${s.code})`;
  const L = live(s);
  const q = L.q;
  const ux = (v, u) => esc(fmt.x(v)) + (isNum(v) ? u : '');
  const M = [
    ['시가총액', fmt.eok(L.mcap) + '억'], ['PER', ux(L.per, '배')], ['조정 PER', ux(L.aper, '배')],
    ['PBR', ux(L.pbr, '배')], ['ROE (최근 4분기)', fmt.pct(s.roe)], ['ROE 5개년 평균', fmt.pct(s.roe5)],
    ['배당수익률', fmt.pct(L.dy, 2)], ['주당배당금(추정)', fmt.won(s.b?.dps) + '원'], ['배당성향 FY25', fmt.pct(s.po25)], ['배당성향 FY24', fmt.pct(s.po24)],
    ['총주주환원율 FY25', fmt.pct(s.payout)], ['EV/영업이익', ux(L.evop, '배')], ['FCF 수익률', fmt.pct(L.fcfy)],
    ['FCF (최근 4분기)', fmt.eok(s.fcf4q) + '억'], ['부채비율', fmt.pct(s.debt, 0)], ['순현금', fmt.eok(s.netcash) + '억'],
  ];
  const qL = s.qL || DB.qLabels, yL = s.yL || DB.yLabels;
  const updPer = new Set((s.dartUpd || []).map((u) => u.period));
  const yFcf = (s.y.ocf || []).map((v, i) => (isNum(v) && isNum(s.y.capex?.[i]) && s.b?.kind === '일반' ? v - s.y.capex[i] : 'n/a'));
  const yRoe = yL.map((y) => { const i = DB.roeLabels.indexOf(y); return i >= 0 ? s.yRoe[i] : 'n/a'; });
  const trow = (label, arr, f) => `<tr><td>${label}</td>${arr.map((v) => `<td class="${typeof v === 'number' && f === 'g' ? cls(v) : ''}">${f === 'p' ? fmt.pct(v) : f === 'g' ? (isNum(v) ? fmt.pct(v) : v) : fmt.eok(v)}</td>`).join('')}</tr>`;
  const gr = (arr) => arr.map((v, i) => (i ? growth(v, arr[i - 1]) : 'n/a'));
  const recent = (discByCode.get(code) || []).slice(0, 3);
  const upd = s.dartUpd || [];

  body.innerHTML = `
  <div class="panel">
    <div class="det-head">
      <div>
        <h2>${starBtn(s.code)} ${esc(s.name)} <span class="tag">${esc(s.market)}</span> <span class="tag">${esc(s.basis)}</span></h2>
        <div class="meta">${s.code} · ${esc(s.sector || '')}${s.product ? ' · ' + esc(s.product) : ''}</div>
      </div>
      <div class="det-price">
        <div class="p">${fmt.won(L.price)}<small style="font-size:.5em;font-weight:700;margin-left:2px">원</small></div>
        ${q ? `<div class="chg ${cls(q.change)}">${fmt.signWon(q.change)} · ${fmt.rate(q.rate)}</div>` : ''}
        <div class="small muted basis">${esc(priceBasis(q))}</div>
        ${q?.over?.price ? `<div class="small muted">시간외 ${fmt.won(q.over.price)} (${fmt.rate(q.over.rate)})</div>` : ''}
      </div>
    </div>
    ${upd.length ? `<div class="notice">DART 자동 갱신: ${upd.map((u) => `<a href="${dartUrl(u.rcept_no)}" target="_blank" rel="noopener"><b>${esc(u.period)}</b> ${esc(u.report_nm || '')}</a> (${ymd(u.rcept_dt)}, ${u.fs === 'CFS' ? '연결' : '별도'})`).join(' · ')}<br><span class="small muted">실적·지배지분·현금흐름과 PER·PBR·ROE·부채비율·EV/영업이익·FCF를 반영했어요. 순현금·주당배당금·배당성향은 엑셀 값입니다.</span></div>` : ''}
    ${recent.length ? `<div class="recent">${recent.map((d) => `<a href="${dartUrl(d.rcept_no)}" target="_blank" rel="noopener">${discTag(d.report_nm)}${esc(d.report_nm)} <span class="muted">${ymd(d.rcept_dt)}</span></a>`).join('')}</div>` : ''}
    <div class="metrics">${M.map(([k, v]) => `<div><div class="k">${k}</div><div class="v">${v}</div></div>`).join('')}</div>
  </div>
  <div class="grid2">
    <div class="panel"><h3>분기 실적 <small>억원, 최근 8개 분기</small></h3><div class="chartbox"><canvas id="chQ"></canvas></div></div>
    <div class="panel"><h3>연도별 실적 <small>억원, ${esc(yL[yL.length - 1])}${/누적/.test(yL[yL.length - 1]) ? '' : ''}</small></h3><div class="chartbox"><canvas id="chY"></canvas></div></div>
  </div>
  <div class="panel"><h3>분기 실적표 <small>억원</small></h3><div class="tablewrap"><table class="tbl">
    <thead><tr><th>구분</th>${qL.map((x) => `<th>${x}${updPer.has(x) ? '<span class="tag">DART</span>' : ''}</th>`).join('')}</tr></thead><tbody>
    ${trow('매출액', s.qRev)}${trow('영업이익', s.qOp)}${trow('당기순이익', s.qNi)}
    ${trow('영업이익률', s.qOp.map((v, i) => margin(v, s.qRev[i])), 'p')}${trow('순이익률', s.qNi.map((v, i) => margin(v, s.qRev[i])), 'p')}
    ${trow('매출액 QoQ', gr(s.qRev), 'g')}${trow('영업이익 QoQ', gr(s.qOp), 'g')}
  </tbody></table></div></div>
  <div class="panel"><h3>연도별 실적표 <small>억원</small></h3><div class="tablewrap"><table class="tbl">
    <thead><tr><th>구분</th>${yL.map((x) => `<th>${x}</th>`).join('')}</tr></thead><tbody>
    ${trow('매출액', s.yRev)}${trow('영업이익', s.yOp)}${trow('당기순이익', s.yNi)}
    ${trow('영업이익률', s.yOp.map((v, i) => margin(v, s.yRev[i])), 'p')}${trow('ROE', yRoe, 'p')}
    ${trow('배당금 지급액', s.y.div || [])}${trow('영업활동현금흐름', s.y.ocf || [])}${trow('설비투자', s.y.capex || [])}${trow('FCF', yFcf)}
    ${trow('매출액 증가율', gr(s.yRev).map((v, i) => (/누적/.test(yL[i]) ? '누적' : v)), 'g')}${trow('영업이익 증가율', gr(s.yOp).map((v, i) => (/누적/.test(yL[i]) ? '누적' : v)), 'g')}
  </tbody></table></div></div>
  <div class="panel"><h3>DART 공시 <small>${LOCAL ? '최근 1년' : '최근 120일'}</small></h3><div id="compDisc"></div></div>
  <div class="panel"><h3>주주환원 · 참고</h3><div class="textrow">
    <div class="k">주주환원</div><div>${esc(s.returnNote || '-')}</div>
    <div class="k">재무상태표</div><div>${esc(s.b?.bsBasis || '-')}</div>
    <div class="k">순현금 구성</div><div class="small">${esc(s.b?.netcashItems || '-')}</div>
    <div class="k">비고</div><div>${esc(s.note || '-')}</div>
  </div></div>`;

  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const C = { rev: 'rgba(128,128,118,.22)', op: css('--text'), ni: '#7fbf2e' };
  const nz = (a) => a.map((v) => (isNum(v) ? v : null));
  const ds = (rev, op, ni) => [
    { type: 'line', label: '영업이익', data: nz(op), borderColor: C.op, backgroundColor: C.op, yAxisID: 'y2', tension: 0.35, pointRadius: 3, borderWidth: 2.5, order: 1 },
    { type: 'line', label: '순이익', data: nz(ni), borderColor: C.ni, backgroundColor: C.ni, yAxisID: 'y2', tension: 0.35, pointRadius: 3, borderWidth: 2.5, order: 2 },
    { label: '매출액', data: nz(rev), backgroundColor: C.rev, borderRadius: 6, order: 3 },
  ];
  bars('chQ', qL, ds(s.qRev, s.qOp, s.qNi), { y2: true });
  bars('chY', yL, ds(s.yRev, s.yOp, s.yNi), { y2: true });
  if (!keepDisc || compDisc.code !== code) loadCompanyDisc(code); else renderCompanyDisc();
}
function goDetail(code) { switchTab('det'); showDetail(code); tick(); window.scrollTo(0, 0); }
$('#detGo').addEventListener('click', () => { const s = resolveStock($('#detSearch').value); if (s) goDetail(s.code); else showDetail($('#detSearch').value.trim()); });
$('#detSearch').addEventListener('change', () => $('#detGo').click());
$('#detSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#detGo').click(); });

/* ---------- 공시 탭 ---------- */
// DART 비고(rm) 코드: 정=정정 있음, 철=철회, 연=연결부분 포함, 공=공정위 공시 (유·코 등 시장 구분은 생략)
const rmText = (rm) => [...(rm || '')].map((c) => ({ 정: '정정 있음', 철: '철회', 연: '연결 포함', 공: '공정위 공시' }[c])).filter(Boolean).join(' · ');
function renderDiscTab() {
  const t = $('#dText').value.trim().toLowerCase();
  const kind = $('#dKind').value, days = +$('#dDays').value, grp = $('#dGroup').value;
  const from = daysAgo(days - 1);
  if (days > 7 && !feedAllLoaded) {        // 클라우드: 7일보다 길게 보면 전체 파일을 한 번 받음
    feedAllLoaded = true;
    $('#discCount').textContent = '공시 불러오는 중…';
    fetch(API.feedAll()).then((r) => r.json()).then((j) => {
      const seen = new Set(DISC.map((d) => d.rcept_no));
      DISC = [...DISC, ...(j.items || []).filter((d) => !seen.has(d.rcept_no))].sort((a, b) => (a.rcept_no < b.rcept_no ? 1 : -1));
      indexDisc(); renderDiscTab();
    }).catch(() => { feedAllLoaded = false; });
  }
  const list = DISC.filter((d) => d.rcept_dt >= from
    && inGroup(d.stock_code, grp)
    && (!kind || (kind === 'hot' ? HOT.test(d.report_nm) || PERF.test(d.report_nm) : discKind(d.report_nm) === kind))
    && (!t || d.corp_name.toLowerCase().includes(t) || d.report_nm.toLowerCase().includes(t)));
  const shown = [...new Set(list.slice(0, 500).map((d) => d.stock_code))].map((c) => BY.get(c)).filter(Boolean);
  $('#discCount').innerHTML = `공시 ${list.length.toLocaleString('ko-KR')}건 ${shown.length ? `<small>${esc(marketBasis(shown))}</small>` : ''}`;
  const n = $('#discNotice');
  if (!DART) n.innerHTML = '<div class="notice warn">서버에 연결되지 않았어요. 시작하기.bat으로 실행하세요.</div>';
  else if (!DART.hasKey) n.innerHTML = '<div class="notice warn">OpenDART 인증키가 필요해요. <button class="linkbtn" data-goto="set"><b>데이터 탭</b></button>에서 입력하면 공시를 모으기 시작합니다.</div>';
  else if (!DART.backfilled) n.innerHTML = `<div class="notice">최근 공시를 처음 모으는 중이에요 (${esc(DART.backfillProgress || '시작')}). 몇 분 걸릴 수 있어요.</div>`;
  else if (DART.lastError) n.innerHTML = `<div class="notice warn">DART 오류: ${esc(DART.lastError)}</div>`;
  else n.innerHTML = '';
  $('#discTable').innerHTML = list.length ? `<thead><tr><th class="l">접수</th><th class="l">회사</th><th class="l">보고서명</th><th class="l">제출인</th><th>주가</th><th>등락률</th></tr></thead><tbody>
    ${list.slice(0, 500).map((d) => {
      const s = BY.get(d.stock_code), L = s ? live(s) : null;
      return `<tr class="${FAV.has(d.stock_code) ? 'favrow' : ''}"><td class="l">${ymd(d.rcept_dt)}</td>
      <td class="l">${s ? `${starBtn(s.code)}<button class="linkbtn name" data-det="${s.code}">${esc(d.corp_name)}</button>` : esc(d.corp_name)}<span class="sub">${d.stock_code} · ${d.corp_cls === 'Y' ? '코스피' : '코스닥'}</span></td>
      <td class="l">${discTag(d.report_nm)}<a href="${dartUrl(d.rcept_no)}" target="_blank" rel="noopener">${esc(d.report_nm)}</a>${rmText(d.rm) ? `<span class="sub">${rmText(d.rm)}</span>` : ''}</td>
      <td class="l muted">${esc(d.flr_nm || '')}</td>
      <td>${L ? fmt.won(L.price) : '-'}</td><td class="${cls(L?.q?.rate)}">${L ? fmt.rate(L.q?.rate) : '-'}</td></tr>`;
    }).join('')}</tbody>` : '<tbody><tr><td class="muted">조건에 맞는 공시가 없어요.</td></tr></tbody>';
  // 화면에 보이는 회사 시세 받기
  const codes = [...new Set(list.slice(0, 120).map((d) => d.stock_code).filter((c) => !Q.has(c)))];
  if (codes.length) fetchQuotes(codes).then(() => { if (curTab === 'disc') renderDiscTab(); });
}
$$('#tab-disc .filters input, #tab-disc .filters select').forEach((el) => el.addEventListener('input', renderDiscTab));
$('#btnSync').addEventListener('click', async () => {
  const b = $('#btnSync'); b.disabled = true; b.textContent = '확인 중…';
  await fetch(API.sync(), { method: 'POST' }).catch(() => {});
  setTimeout(async () => { await dartCycle(); b.disabled = false; b.textContent = '지금 확인'; renderDiscTab(); }, 4000);
});

/* ---------- 데이터 탭 ---------- */
function budgetHtml(b) {
  if (!b) return '';
  const n = (v) => (v || 0).toLocaleString('ko-KR');
  const u = b.usage || { total: 0, by: {} };
  const pct = Math.min(100, (u.total / b.limit) * 100);
  const by = u.by || {};
  const name = { poll: '공시 목록', fin: '재무제표', company: '종목 공시 조회', corp: '고유번호', verify: '검증', other: '기타' };
  const iv = b.pollSec ? (b.pollSec >= 60 ? Math.round(b.pollSec / 60) + '분' : b.pollSec + '초') : '-';
  return `<div class="k">오늘 API 호출</div><div>
      <div class="meter"><span style="width:${pct.toFixed(1)}%"></span></div>
      ${n(u.total)} / ${n(b.limit)}회 (${pct.toFixed(1)}%)
      <div class="small muted">${Object.entries(by).map(([k, v]) => `${name[k] || k} ${n(v)}`).join(' · ') || '-'}</div>
      <div class="small muted">배분: 공시 목록 ${n(b.poll)} · 화면 조회 예약 3,000 · 재무제표 최대 ${n(b.fin)} · 여유 ${n(b.limit - b.hard)} — 다음 확인까지 ${iv}, 이번 주기 재무 최대 ${n(b.finPerCycle)}건</div>
    </div>`;
}
function renderSet() {
  renderSyncPanel();
  const d = DART;
  $('#dartKeyBox').hidden = !LOCAL;
  $('#cloudNote').hidden = LOCAL;
  $('#dartInfo').innerHTML = !d ? '<div class="k">상태</div><div>서버 연결 안 됨</div>' : `
    <div class="k">인증키</div><div>${d.hasKey ? '설정됨 ✓' : '<b class="down">필요</b>'}</div>
    <div class="k">마지막 확인</div><div>${esc(d.lastPoll ? d.lastPoll.replace('T', ' ').slice(0, 19) : '-')}${d.backfilled ? '' : ' (처음 모으는 중 ' + esc(d.backfillProgress || '') + ')'}</div>
    <div class="k">보관 중인 공시</div><div>${d.disclosures.toLocaleString('ko-KR')}건 (상장사, ${esc(ymd(d.since || ''))}부터)</div>
    <div class="k">재무 자동 갱신</div><div>${d.updatedCompanies}개사 반영 · 대기 ${d.pending}건${d.pending ? ' <span class="small muted">(재무 API는 공시 후 바로 안 나올 수 있어 자동 재시도)</span>' : ''}</div>
    ${budgetHtml(d.budget)}
    ${d.lastError ? `<div class="k">오류</div><div class="down">${esc(d.lastError)}</div>` : ''}`;
  $('#dartLog').textContent = d?.log?.slice().reverse().join('\n') || '';
  $('#dataInfo').innerHTML = `
    <div class="k">원본 파일</div><div>${esc(DB.source)}</div>
    <div class="k">변환 시각</div><div>${esc(DB.generated.replace('T', ' '))}</div>
    <div class="k">종목 수</div><div>${DB.stocks.length.toLocaleString('ko-KR')}개 (코스피 ${DB.stocks.filter((s) => s.market === '코스피').length} · 코스닥 ${DB.stocks.filter((s) => s.market === '코스닥').length})</div>
    <div class="k">최근 분기 / 연도</div><div>${esc(DB.latestQuarter)} / ${esc(DB.latestYear)}</div>
    <div class="k">엑셀 기준 시세</div><div>${esc(DB.priceNote)}</div>
    <div class="k">실시간 시세</div><div>${lastQuoteAt ? '네이버 증권 · ' + lastQuoteAt.toLocaleString('ko-KR') : '아직 받지 않음'}</div>
    <div class="k">관심그룹</div><div>${GROUPS.map((g) => `${esc(g.name)} ${g.codes.length}`).join(' · ') || '-'} <span class="muted small">(이 기기에 저장)</span><br><button class="btn sm" id="favReset" style="margin-top:6px">엑셀 관심 40선을 그룹으로 추가</button></div>`;
}
$('#dartKeySave').addEventListener('click', async () => {
  const k = $('#dartKey').value.trim();
  const msg = $('#dartKeyMsg');
  msg.textContent = '확인 중…';
  try {
    const r = await fetch('api/dart/key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: k }) });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error);
    msg.textContent = '저장했어요. 최근 공시를 모으기 시작합니다.';
    $('#dartKey').value = '';
    setTimeout(dartCycle, 1500);
  } catch (e) { msg.textContent = '실패: ' + e.message; }
});

/* ---------- 공통 이벤트 ---------- */
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-det],[data-fav],[data-goto],[data-grp],[data-grpadd],[data-grpren],[data-grpdel],#favReset');
  if (!t) return;
  const d = t.dataset;
  if (t.id === 'favReset') {
    const g = newGroup('엑셀 관심 40선');
    g.codes = DB.stocks.filter((s) => s.fav).map((s) => s.code);
    saveGroups(); afterGroupChange(); renderSet();
    return;
  }
  if (d.det) goDetail(d.det);
  else if (d.goto) switchTab(d.goto);
  else if (d.fav) {
    if (menuCode === d.fav && !$('#grpMenu').hidden) closeGroupMenu();
    else openGroupMenu(d.fav, t);
  } else if (d.grp !== undefined) {
    curGroup = d.grp; setLS('scr.group', curGroup);
    scrPage = 0; renderGroupChips(); renderScr(); tick();
  } else if (d.grpadd) {
    const g = newGroup(prompt('새 관심그룹 이름', ''));
    if (g) { curGroup = g.id; setLS('scr.group', curGroup); afterGroupChange(); renderScr(); }
  } else if (d.grpren) {
    const g = groupOf(d.grpren);
    const name = g && prompt('그룹 이름 바꾸기', g.name);
    if (name && name.trim()) { g.name = name.trim().slice(0, 20); saveGroups(); afterGroupChange(); }
  } else if (d.grpdel) {
    const g = groupOf(d.grpdel);
    if (g && confirm(`「${g.name}」 그룹을 지울까요? (종목 ${g.codes.length}개, 다른 그룹에 있는 종목은 그대로)`)) {
      GROUPS = GROUPS.filter((x) => x.id !== g.id);
      curGroup = ''; setLS('scr.group', '');
      saveGroups(); afterGroupChange(); renderScr();
      $$('[data-fav]').forEach((b) => { const on = FAV.has(b.dataset.fav); b.classList.toggle('on', on); b.textContent = on ? '★' : '☆'; });
    }
  }
});

function switchTab(tab) {
  curTab = tab;
  $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $$('.tab').forEach((s) => (s.hidden = s.id !== 'tab-' + tab));
  setLS('tab', tab);
  if (tab === 'scr') refreshAll(false);
  if (tab === 'disc') markDiscSeen();
  renderCurrent();
}
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) switchTab(b.dataset.tab); });

function renderCurrent() {
  if (!DB) return;
  if (curTab === 'scr') renderScr();
  else if (curTab === 'det') { if (detCode) showDetail(detCode, true); else showDetail(getLS('det.code', null)); }
  else if (curTab === 'disc') renderDiscTab();
  else if (curTab === 'set') renderSet();
}

/* ---------- 시작 ---------- */
/* ---------- 홈 화면 앱 설치 ---------- */
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
    // 앱을 다시 볼 때마다 새 버전이 있는지 확인
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    setInterval(() => reg.update().catch(() => {}), 10 * 60 * 1000);
  }).catch(() => {});
  // 새 버전 서비스워커가 자리 잡으면 화면을 한 번 새로 불러와 새 코드로 바꿈
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded) return;
    reloaded = true;
    location.reload();
  });
}
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const ua = navigator.userAgent;
const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
const inApp = /KAKAOTALK|NAVER|Instagram|FBAN|FBAV|Line\//i.test(ua);   // 앱 안 브라우저는 설치 불가
const isPhone = matchMedia('(max-width: 760px)').matches || navigator.maxTouchPoints > 1;
let installEvt = null;
function showInstall() {
  if (isStandalone() || !isPhone || getLS('install.closed', false)) return;
  const how = $('#installHow'), btn = $('#installBtn');
  if (inApp) { how.textContent = '이 화면 오른쪽 위 메뉴에서 「다른 브라우저로 열기」(사파리·크롬) 후 설치할 수 있어요'; btn.hidden = true; }
  else if (isIOS) { how.innerHTML = '사파리 아래쪽 <b>공유 버튼(□↑)</b> → <b>홈 화면에 추가</b>'; btn.hidden = true; }
  else if (installEvt) { how.textContent = '아이콘을 눌러 앱처럼 바로 열 수 있어요'; btn.hidden = false; }
  else { how.innerHTML = '브라우저 메뉴(⋮) → <b>홈 화면에 추가</b> 또는 <b>앱 설치</b>'; btn.hidden = true; }
  $('#installBar').hidden = false;
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; showInstall(); });
window.addEventListener('appinstalled', () => { $('#installBar').hidden = true; installEvt = null; });
$('#installBtn').addEventListener('click', async () => {
  if (!installEvt) return;
  installEvt.prompt();
  const r = await installEvt.userChoice.catch(() => null);
  if (r?.outcome === 'accepted') $('#installBar').hidden = true;
  installEvt = null;
});
$('#installClose').addEventListener('click', () => { $('#installBar').hidden = true; setLS('install.closed', true); });
setTimeout(showInstall, 1500);

(async function init() {
  try {
    DB = await (await fetch('data/stocks.json')).json();
  } catch (e) {
    $('#loading').innerHTML = '데이터를 불러오지 못했어요.<br><small>폴더의 <b>시작하기.bat</b>을 실행한 뒤 http://localhost:8000 으로 여세요.</small>';
    return;
  }
  BY = new Map(DB.stocks.map((s) => [s.code, s]));
  loadGroups();
  renderGroupChips();
  fillGroupSelect();
  // 연결 링크(#sync=코드)로 들어온 경우: 이 기기를 그 동기화에 연결
  const hm = location.hash.match(/sync=([A-Za-z0-9]{24,64})/);
  if (hm) {
    history.replaceState(null, '', location.pathname + location.search);
    if (hm[1] === syncCode) toast('이미 연결된 기기예요');
    else if (confirm('다른 기기의 관심그룹과 동기화할까요?\n이 기기의 관심그룹은 합쳐집니다 (이름이 같은 그룹은 종목을 합침).')) joinSync(hm[1]);
  } else pullGroups();
  $('#loading').remove();
  $('#stockList').innerHTML = DB.stocks.map((s) => `<option value="${esc(s.name)} (${s.code})">`).join('');
  const sectors = [...new Set(DB.stocks.map((s) => s.sector).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ko'));
  $('#fSector').innerHTML += sectors.map((x) => `<option>${esc(x)}</option>`).join('');
  await Promise.all([loadStatus(), loadDisc(true), loadOverlay()]);
  let start = getLS('tab', 'scr');
  if (!['scr', 'det', 'disc', 'set'].includes(start)) start = 'scr';
  switchTab(start);
  await tick();
  setInterval(tick, 15000);                                                    // 관심·조회 종목 15초
  setInterval(() => { if (curTab === 'scr' && !document.hidden) refreshAll(false); }, 60000);
  setInterval(() => { if (!document.hidden) dartCycle(); }, 30000);            // 공시·재무 30초마다 서버 확인
  setInterval(pullGroups, 60000);                                              // 다른 기기에서 바꾼 관심그룹 1분마다
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { tick(); dartCycle(); pullGroups(); } });
})();
