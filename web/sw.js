/* 종목 분석기 서비스워커 — 홈 화면 앱 설치 + 빠른 실행
 * - 화면 파일·엑셀 데이터: 네트워크 우선(새 버전이 바로 보이게), 끊기면 저장본
 * - 글꼴·차트 라이브러리(CDN): 저장본 우선
 * - 시세(Worker)·DART 결과(raw.githubusercontent): 건드리지 않음 (항상 실시간)
 */
const VERSION = 'sa-v5';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'config.js', 'manifest.json', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'icon.svg'];
const CDN = ['cdn.jsdelivr.net'];

self.addEventListener('install', (e) => {
  // cache: 'reload' — 저장할 때도 브라우저 캐시 말고 서버의 최신 파일을 받음
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function networkFirst(req) {
  const cache = await caches.open(VERSION);
  try {
    // no-cache: 브라우저 HTTP 캐시(GitHub Pages는 10분)를 건너뛰고 서버에 확인 → 배포가 바로 반영
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    throw new Error('offline');
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(VERSION);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) e.respondWith(networkFirst(req));
  else if (CDN.includes(url.hostname)) e.respondWith(cacheFirst(req));
  // 그 밖(시세 Worker, GitHub raw 데이터)은 서비스워커를 거치지 않음
});
