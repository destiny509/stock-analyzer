/* 배포 설정
 * - PC에서 server.py로 열면(localhost·192.168.x.x) 로컬 서버 API를 씁니다.
 * - 그 밖의 주소(GitHub Pages 등)에서는 아래 클라우드 설정을 씁니다.
 */
window.APP_CONFIG = {
  // Cloudflare Worker 주소 (시세·종목 공시·지금 확인)
  workerUrl: 'https://stock-analyzer.destiny509-stock.workers.dev',
  // DART 수집 결과 (GitHub data 브랜치)
  dataUrl: 'https://raw.githubusercontent.com/destiny509/stock-analyzer/data/public/',
};
