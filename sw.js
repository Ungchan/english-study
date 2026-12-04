// 서비스 워커: 앱 파일 보관(오프라인에서도 열림) + 다른 앱에서 공유받은 파일 받기
const SHELL = 'shell-v8';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'store.js', 'srs.js', 'claude.js', 'sync.js', 'pron.js', 'stress.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);

  // 공유받기: 카톡 PDF·갤러리 사진 → share-inbox 캐시에 넣고 앱을 연다
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      const form = await e.request.formData();
      const files = form.getAll('files');
      const cache = await caches.open('share-inbox');
      // 글 공유 (챗봇 답 복사 등)
      const text = [form.get('title'), form.get('text'), form.get('url')].filter(Boolean).join('\n');
      if (text.trim()) {
        const key = new URL(`./shared-file?id=${Date.now()}${Math.random()}&kind=text`, self.registration.scope);
        await cache.put(key, new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
      }
      for (const f of files) {
        if (!(f instanceof File)) continue;
        const key = new URL(`./shared-file?id=${Date.now()}${Math.random()}&name=${encodeURIComponent(f.name)}`, self.registration.scope);
        await cache.put(key, new Response(f, { headers: { 'Content-Type': f.type } }));
      }
      return Response.redirect(new URL('./?shared=1#home', self.registration.scope).href, 303);
    })());
    return;
  }

  if (e.request.method !== 'GET' || url.origin !== location.origin) return;

  // 앱 파일: 인터넷이 되면 새 버전, 안 되면 보관본
  e.respondWith((async () => {
    try {
      const res = await fetch(e.request);
      if (res.ok) (await caches.open(SHELL)).put(e.request, res.clone());
      return res;
    } catch {
      const hit = await caches.match(e.request, { ignoreSearch: true });
      return hit || caches.match('index.html');
    }
  })());
});
