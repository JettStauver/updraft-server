// Updraft's server on a computer of your own: `node server.mjs`, or docker compose up. See README.md.
// The code that handles accounts and sync is the same as in Updraft's cloud (server/src). This adds what Cloudflare does there: listening,
// files, the pages, and a limit on what anyone can send.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { WebSocketServer } from 'ws';
import { openDb, openFiles, openLimit, openLinks } from './cloudflare.mjs';
import { openMachines } from './machines.mjs';

const { default: api, Link } = await import('../src/index.js');
const { default: site } = await import('../../website/src/index.js');
const { inviteLink, newPerson, terminalFor } = await import('../src/own.js');

const here = import.meta.dirname, PAGES = join(here, '../../website/public');
const VERSION = JSON.parse(readFileSync(join(here, '../../package.json'), 'utf8')).version;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.wasm': 'application/wasm', '.ico': 'image/x-icon' };

/** The addresses people open this server at. Everything else is refused, so no other website can point its name at this server. */
export function addresses(text) {
  const list = String(text ?? '').split(',').map((a) => a.trim()).filter(Boolean).map((a) => new URL(a.includes('://') ? a : `https://${a}`));
  if (!list.length) throw new Error('Set ADDRESS to where people open this server, such as https://updraft.example.com');
  for (const u of list) if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) throw new Error(`${u.origin}: the address has to start with https://. Signing in doesn't work without it.`);
  return new Map(list.map((u) => [u.host, u.origin]));
}

const file = (path) => {
  const at = resolve(PAGES, `.${path}`);
  if (!at.startsWith(PAGES + sep)) return null;
  try { return realpathSync(at) === at && extname(at) ? readFileSync(at) : null; } catch { return null; }
};
/** The website's own pages, from its folder. Its sign-in page hears that it is on someone's own server. */
const ASSETS = { async fetch(req) {
  let path; try { path = decodeURIComponent(new URL(req.url).pathname); } catch { path = ''; }
  if (path === '/login') path = '/login.html';
  if (path === '/app' || path === '/app/') path = '/app/index.html';
  let bytes = file(path);
  if (!bytes) return new Response('Not found', { status: 404 });
  if (path === '/login.html') bytes = String(bytes).replace('<html lang="en">', '<html lang="en" data-own>');
  return new Response(bytes, { headers: { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': path.startsWith('/app/assets/') ? 'max-age=31536000, immutable' : 'no-cache' } });
} };
const VENDOR = { '/server.js': 'server.js', '/server.css': 'server.css', '/signin.js': 'signin.js', '/vendor/xterm.js': '../node_modules/@xterm/xterm/lib/xterm.mjs', '/vendor/xterm.css': '../node_modules/@xterm/xterm/css/xterm.css', '/vendor/fit.js': '../node_modules/@xterm/addon-fit/lib/addon-fit.mjs', '/vendor/qr.js': '../node_modules/uqr/dist/index.mjs' };
const page = (name, type) => new Response(readFileSync(join(here, name)), { headers: { 'content-type': TYPES[type], 'cache-control': 'no-cache' } });
const PASSED_ON = /^\/(v1\/|login(\/|$)|app(\/|$)|fonts\/|(site|login)\.css$|(login|key)\.js$|logo\.svg$|favicon\.png$)/;

async function answer(req, env) {
  const url = new URL(req.url), look = req.method === 'GET' || req.method === 'HEAD';
  if (url.pathname === '/' && look) return new Response(null, { status: 302, headers: { location: '/server' } });
  if (url.pathname === '/server' && look) {
    const r = page('server.html', '.html');
    // xterm writes its own styles into the page, hence unsafe-inline for those only
    r.headers.set('content-security-policy', `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self' ${url.origin.replace(/^http/, 'ws')}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    return r;
  }
  if (Object.hasOwn(VENDOR, url.pathname) && look) return page(VENDOR[url.pathname], extname(url.pathname));
  if (!PASSED_ON.test(url.pathname)) return new Response('Not found', { status: 404 });
  return site.fetch(req, env);
}

const most = (path) => (/^\/v1\/blobs\/move-/.test(path) ? 201e6 : /^\/v1\/(blobs|updates)\//.test(path) ? 61e6 : path === '/v1/avatar' || path === '/v1/open' ? 1e6 : 64e3);
class TooBig extends Error {}
/** How a machine calls this server, over the one way out it has to anything nearby (machines/manager.mjs). Only sync is answered there. */
const HOME = 'http://10.0.2.2:8787', FROM_MACHINE = /^\/v1\/(me|key|live|push|limits|blobs\/[\w-]+)(\?|$)/;

/** more: extra or other settings and stand-ins, for the checks. */
export async function start({ port = 8787, host, data, address, more = {} }) {
  const known = addresses(address);
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const DB = openDb(join(data, 'updraft.db'), join(here, '../migrations'));
  const secretAt = join(data, 'secret.key'); // locks the copies of account keys; not in the database, so a stolen database alone reads nothing
  if (!existsSync(secretAt)) writeFileSync(secretAt, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
  const terminals = new Set(); // { ws, owner, device }
  const env = {
    DB, FILES: openFiles(DB.raw, join(data, 'files')), LIMIT: openLimit(30), KEY_SECRET: readFileSync(secretAt, 'utf8').trim(), VERSION, OWN: '1',
    MACHINES: /\b(machines|no-vm)\b/.test(process.env.PARTS ?? '') ? openMachines('/run/updraft/machines.sock') : null,
    status() {
      const { bavail, bsize, blocks } = statfsSync(data);
      return { version: VERSION, addresses: [...known.values()], used: Number(DB.raw.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM _files').get().n), free: bavail * bsize, disk: blocks * bsize };
    },
    ...more,
  };
  const links = openLinks(DB.raw, Link, env);
  // Whoever is signed out also loses their open terminals.
  env.LINK = { getByName: (user) => { const link = links.getByName(user); return new Proxy(link, { get: (o, k) => (k === 'kick' ? (device) => { for (const t of terminals) if (t.owner === user && (!device || t.device === device)) t.ws.close(4001, 'Signed out'); o.kick(device); } : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) }); } };
  env.API = { fetch: (req) => api.fetch(req, env) };
  env.ASSETS = ASSETS;

  /** What the browser or app sent, as the server's code expects it. Null: not for us. */
  const request = (req, res) => {
    const origin = req.home ? HOME : known.get(req.headers.host);
    if (!origin || !req.url.startsWith('/')) return null;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (k !== 'cf-connecting-ip') headers.set(k, String(v));
    // The last address was added by the proxy in front of us (Caddy, Tailscale or a tunnel); any before it are the visitor's own claim.
    headers.set('cf-connecting-ip', String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim() || req.socket.remoteAddress || 'unknown');
    const has = res && !['GET', 'HEAD'].includes(req.method), limit = most(req.url);
    if (has && Number(req.headers['content-length']) > limit) throw new TooBig();
    let n = 0;
    const inn = has && req.pipe(new PassThrough());
    if (inn) req.once('close', () => { if (!req.complete) inn.destroy(new Error('cut off')); });
    const body = has ? Readable.toWeb(inn).pipeThrough(new TransformStream({ transform(part, c) { n += part.byteLength; if (n > limit) c.error(new TooBig()); else c.enqueue(part); } })) : undefined;
    return new Request(origin + req.url, { method: req.method, headers, ...(body && { body, duplex: 'half' }) });
  };
  // What was refused unread still has to come in, or the sender sees a broken connection instead of the answer.
  const drain = (req) => { if (!req.complete) { req.on('error', () => {}); req.unpipe?.(); req.resume(); } };
  const say = (res, status, text) => { if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: text })); else res.destroy(); };

  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/healthz') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"updraft":"server"}'); // how the app tells it's one of these
      const asked = request(req, res);
      if (!asked) return say(res, 421, 'This server doesn’t go by this address. Add it to ADDRESS in its settings.');
      const r = await answer(asked, env);
      if (r.status === 101) return say(res, 426, 'Bad request');
      const headers = Object.fromEntries(r.headers);
      delete headers['set-cookie'];
      if (r.headers.getSetCookie().length) headers['set-cookie'] = r.headers.getSetCookie();
      if (!req.home && known.get(req.headers.host).startsWith('https:')) headers['strict-transport-security'] = 'max-age=31536000';
      res.writeHead(r.status, { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', ...headers });
      drain(req);
      if (r.body && req.method !== 'HEAD') await pipeline(Readable.fromWeb(r.body), res); else res.end();
    } catch (e) {
      drain(req);
      if (e instanceof TooBig) return say(res, 413, 'Too big');
      if (res.destroyed || (req.destroyed && !req.complete)) return void res.destroy(); // they left
      console.error(e.stack ?? String(e));
      say(res, 500, 'Something went wrong on this server.');
    }
  });
  server.requestTimeout = 11 * 60e3; // the app gives a big upload 10 minutes

  const wss = new WebSocketServer({ noServer: true, maxPayload: 4e6 });
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const no = (status) => socket.end(`HTTP/1.1 ${status} No\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    try {
      const asked = request(req);
      if (!asked) return no(421);
      const url = new URL(asked.url), origin = req.headers.origin;
      let accept;
      if (url.pathname === '/v1/live') {
        const r = await api.fetch(asked, env);
        if (r.status !== 101) return no(r.status);
        accept = r.accept;
      } else if (url.pathname === '/v1/terminal' && env.MACHINES) {
        if (origin !== url.origin) return no(403); // only our own page has a terminal
        const t = await terminalFor(env, url.searchParams.get('ticket'));
        if (!t) return no(401);
        accept = (ws) => { const mine = { ws, ...t }; terminals.add(mine); ws.on('close', () => terminals.delete(mine)); env.MACHINES.terminal(ws, t.owner, t.id); };
      } else return no(404);
      wss.handleUpgrade(req, socket, head, (ws) => { ws.alive = true; ws.on('pong', () => { ws.alive = true; }); accept(ws); });
    } catch (e) { console.error(e.stack ?? String(e)); no(500); }
  });

  // The machines' own door: a socket file, shared with the machines service only.
  const home = env.MACHINES && more.home !== null && createServer((req, res) => { if (!FROM_MACHINE.test(req.url)) { drain(req); return say(res, 404, 'Not found'); } req.home = true; server.emit('request', req, res); });
  if (home) {
    home.requestTimeout = server.requestTimeout;
    home.on('upgrade', (req, socket, head) => { if (!req.url.startsWith('/v1/live?')) return socket.destroy(); req.home = true; server.emit('upgrade', req, socket, head); });
    const at = more.home ?? '/run/updraft/home.sock';
    const open = () => { if (typeof at === 'number') return home.listen(at, 'localhost'); rmSync(at, { force: true }); home.listen(at, () => chmodSync(at, 0o600)); };
    home.on('error', (e) => { if (['EACCES', 'ENOENT', 'EADDRINUSE'].includes(e.code)) setTimeout(() => server.listening && open(), 2e3); else console.error('home', e.message); }); // the machines service may still be starting
    open();
  }

  // Connections that are gone without a word (a laptop that went to sleep) don't stay "online".
  const beat = setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) ws.terminate(); else { ws.alive = false; ws.ping(); } } }, 60e3);
  const clean = () => api.scheduled(null, env).catch((e) => console.error('cleaning up', String(e)));
  clean();
  const daily = setInterval(clean, 864e5);

  await new Promise((ok, no) => server.once('error', no).listen(port, host, ok));
  const origin = [...known.values()][0];
  // Until an admin has signed in: a link in the log, new at every start.
  if (!DB.raw.prepare('SELECT 1 FROM users u WHERE admin = 1 AND (EXISTS (SELECT 1 FROM keys WHERE user_id = u.id) OR EXISTS (SELECT 1 FROM devices WHERE user_id = u.id))').get() && env.OWN) {
    const id = DB.raw.prepare('SELECT id FROM users WHERE admin = 1').get()?.id ?? await newPerson(env, 'Owner', true);
    console.log(`\nUpdraft is ready. Open this link to make your account, and share it with nobody. It works once, for a day:\n\n  ${await inviteLink(env, origin, id, 864e5)}\n`);
  } else console.log(`Updraft ${VERSION} is running at ${origin}`);
  return { env, server, port: server.address().port, async stop() { clearInterval(beat); clearInterval(daily); home?.close?.(); home?.closeAllConnections?.(); for (const ws of wss.clients) ws.terminate(); server.closeAllConnections(); await new Promise((r) => server.close(r)); DB.raw.close(); } };
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const data = process.env.DATA ?? join(here, 'data');
  // Lost every key? Whoever can open the server itself can make a new sign-in link: node server.mjs link [name]
  if (process.argv[2] === 'link') {
    const DB = openDb(join(data, 'updraft.db'), join(here, '../migrations')), name = process.argv.slice(3).join(' ');
    const who = name ? DB.raw.prepare('SELECT id FROM users WHERE lower(email) = lower(?)').get(name) : DB.raw.prepare('SELECT id FROM users WHERE admin = 1 ORDER BY created').get();
    if (!who) { console.error(name ? `Nobody here is called ${name}.` : 'There is no admin yet. The link is in the log of the server.'); process.exit(1); }
    console.log(await inviteLink({ DB }, [...addresses(process.env.ADDRESS).values()][0], who.id));
    process.exit(0);
  }
  try {
    const s = await start({ port: Number(process.env.PORT ?? 8787), host: process.env.HOST, data, address: process.env.ADDRESS });
    for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => s.stop().then(() => process.exit(0)));
  } catch (e) { console.error(e.message); process.exit(1); }
}
