/*
 * 한글 에디터 — 서비스 워커 (PWA)
 *
 * - 설치 가능한 웹앱 조건(HTTPS + 매니페스트 + fetch 핸들러 있는 서비스 워커)을 채운다.
 * - 같은 출처(앱 자신)의 앱 셸만 다룬다. 편집기 본체(@rhwp/editor → rhwp-studio iframe),
 *   웹 글꼴 CDN, WASM 등 다른 출처 요청은 가로채지 않고 그대로 브라우저에 맡긴다.
 * - HTML 내비게이션은 네트워크 우선(새 배포가 바로 반영됨), 실패할 때만 캐시로 연다.
 * - 그 밖의 같은 출처 정적 자산은 캐시 두고 뒤에서 갱신(stale-while-revalidate).
 * - 새 워커가 설치되면 바로 활성화(skipWaiting)하고 페이지를 넘겨받으며(clients.claim),
 *   이전 버전 캐시는 지운다.
 */

const CACHE_PREFIX = 'hwp-editor-';
const CACHE_VERSION = 'v2';
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;

const SW_URL = new URL(self.location.href);
/** 예: https://ncdavid1978-crypto.github.io/hwp-editor/ */
const SCOPE_URL = new URL('./', SW_URL);

/** 설치 직후 미리 받아 두는 앱 셸 (모두 현재 스코프 기준 상대 경로) */
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

/** 내비게이션이 오프라인이거나 실패했을 때 대신 보여 줄 문서 */
const NAV_FALLBACK = './index.html';

const abs = (path) => new URL(path, SCOPE_URL).href;

const OFFLINE_HTML =
  '<!doctype html><html lang="ko"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>한글 에디터 — 오프라인</title></head>' +
  '<body style="font-family:system-ui,sans-serif;padding:32px;text-align:center;color:#1b2430">' +
  '<h1 style="font-size:18px">한글 에디터</h1>' +
  '<p>지금은 오프라인이라 화면을 불러오지 못했어요.<br>인터넷에 연결된 뒤 다시 열어 주세요.</p>' +
  '</body></html>';

/* ───────────────────────── install: 앱 셸 미리 캐시 ───────────────────────── */

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // cache.addAll 은 하나만 실패해도 전체가 실패하므로 파일별로 받는다.
      // (한 항목이 실패해도 설치는 계속되고, 그 파일은 다음 요청 때 캐시된다)
      await Promise.all(
        APP_SHELL.map(async (path) => {
          try {
            const res = await fetch(abs(path), { cache: 'reload' });
            if (res && res.ok) await cache.put(abs(path), res);
          } catch {
            /* 오프라인 설치 등 — 이번에는 건너뛰고 런타임에 채운다 */
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

/* ───────────────────────── activate: 옛 캐시 정리 + 페이지 넘겨받기 ───────────────────────── */

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

/* ───────────────────────── fetch: 같은 출처만 처리 ───────────────────────── */

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  // 다른 출처(편집기 스튜디오 iframe, CDN, WASM, 웹 글꼴 등)는 그대로 통과시킨다.
  if (url.origin !== self.location.origin) return;
  // 이 앱의 스코프(/hwp-editor/) 밖 경로는 건드리지 않는다.
  if (!url.pathname.startsWith(SCOPE_URL.pathname)) return;
  // 워커 스크립트 자체는 캐시하지 않는다(업데이트 확인 보장).
  if (url.pathname === SW_URL.pathname) return;

  if (req.mode === 'navigate') {
    event.respondWith(navigateNetworkFirst(req));
    return;
  }
  event.respondWith(staleWhileRevalidate(event, req));
});

/** HTML 내비게이션: 네트워크 우선 → 실패 시 캐시된 index.html */
async function navigateNetworkFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const fresh = await fetch(req);
    if (fresh && fresh.ok) {
      cache.put(abs(NAV_FALLBACK), fresh.clone()).catch(() => {});
    }
    return fresh;
  } catch {
    const cached = (await cache.match(abs(NAV_FALLBACK))) || (await cache.match(abs('./')));
    if (cached) return cached;
    return new Response(OFFLINE_HTML, {
      status: 503,
      statusText: 'Offline',
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
}

/** 정적 자산: 캐시가 있으면 바로 주고, 뒤에서 최신본으로 갱신 */
async function staleWhileRevalidate(event, req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);

  const update = fetch(req)
    .then(async (res) => {
      if (res && res.ok) {
        try {
          await cache.put(req, res.clone());
        } catch {
          /* 저장 실패는 응답 전달에 영향 없음 */
        }
      }
      return res;
    })
    .catch(() => null);

  if (cached) {
    event.waitUntil(update.then(() => undefined));
    return cached;
  }

  const fresh = await update;
  if (fresh) return fresh;
  return new Response('', { status: 504, statusText: 'Gateway Timeout' });
}
