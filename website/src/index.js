// buildwithupdraft.com. The pages are plain files in public/ (app/ is built from src/ by `npm run build:web`). This sends everyone to https
// without www, hands out the installers, which build.ps1 and build.sh upload, and passes sign-in and the web app's requests on to the
// API (server/), so people never see another address.
// Only the files below can be reached: the same bucket holds people's synced data.
const INSTALLERS = {
  '/download/windows': ['download/win-x64.exe', 'Updraft-Setup.exe', 'application/vnd.microsoft.portable-executable'],
  '/download/mac': ['download/mac-arm64.dmg', 'Updraft.dmg', 'application/x-apple-diskimage'],
};
/** Updraft for the machines of someone's own server (server/self-host/machines/Dockerfile, uploaded by scripts/linux.sh). Every version stays. */
const linux = (path) => { const v = path.match(/^\/download\/linux\/(\d{1,4}(?:\.\d{1,4}){2})$/)?.[1]; return v && [`download/linux-x64-${v}`, 'updraft', 'application/octet-stream']; };

/** The pages that handle a sign-in or your chats: only our own files, and nobody can put them in a frame. */
const locked = (page, url, more) => {
  const headers = new Headers(page.headers);
  for (const [k, v] of Object.entries({
    'content-security-policy': `default-src 'none'; script-src 'self'; font-src 'self'; connect-src 'self' ${url.origin.replace(/^http/, 'ws')}; ${more}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  })) headers.set(k, v);
  return new Response(page.body, { status: page.status, headers });
};

export default {
  async fetch(req, env) {
    const url = new URL(req.url), file = Object.hasOwn(INSTALLERS, url.pathname) ? INSTALLERS[url.pathname] : linux(url.pathname), look = req.method === 'GET' || req.method === 'HEAD';
    if (url.hostname.endsWith('buildwithupdraft.com') && (url.protocol === 'http:' || url.hostname !== 'buildwithupdraft.com')) return Response.redirect(`https://buildwithupdraft.com${url.pathname}${url.search}`, 301);
    if (url.pathname.startsWith('/v1/') || (url.pathname.startsWith('/login/') && !look)) return env.API.fetch(req);
    if (!file) {
      const login = /^\/login(\/(link|add|done|invite|join))?$/.test(url.pathname);
      const page = await env.ASSETS.fetch(login ? new Request(`${url.origin}/login`, req) : req);
      if (page.status === 404) return new Response('This page does not exist. Go to https://buildwithupdraft.com', { status: 404 });
      if (login) return locked(page, url, "style-src 'self'; img-src 'self'");
      if (/^\/app(\/|$)/.test(url.pathname)) return locked(page, url, "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src data: blob:");
      return page;
    }
    if (!look) return new Response('Not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
    const [key, name, type] = file, found = req.method === 'HEAD' ? await env.FILES.head(key) : await env.FILES.get(key);
    if (!found) return new Response('This download is not available right now. Try again later.', { status: 503 });
    return new Response(found.body ?? null, { headers: {
      'content-type': type, 'content-length': String(found.size), 'content-disposition': `attachment; filename="${name}"`,
      etag: found.httpEtag, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
    } });
  },
};
