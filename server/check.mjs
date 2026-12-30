// Runs the real server locally (wrangler dev, throwaway database) and walks through sign-in, devices and sync: npm run check
// With --own, the same walk through the server people run themselves (self-host/), which has to behave exactly alike.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PORT = 8799, API = `http://localhost:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'updraft-api-'));
const wrangler = join(import.meta.dirname, 'node_modules/wrangler/bin/wrangler.js');
const env = { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' };
const at = { cwd: import.meta.dirname, env }, own = process.argv.includes('--own');
if (!own) execFileSync(process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'updraft', '--local', '--persist-to', dir], at);
// Stands in for Google's signing keys.
const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
const certs = createServer((_, res) => res.end(JSON.stringify({ keys: [{ ...google.publicKey.export({ format: 'jwk' }), kid: 'k1' }] }))).listen(0, '127.0.0.1');
await new Promise((r) => certs.once('listening', r));
// And for Apple's notification service: keeps what it gets, and says one phone is gone.
const pushed = [], apnsKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const apple = createServer((req, res) => { let t = ''; req.on('data', (d) => (t += d)).on('end', () => { const to = req.url.split('/').pop(); pushed.push({ to, auth: req.headers.authorization, topic: req.headers['apns-topic'], ...JSON.parse(t) }); res.statusCode = /^d+$/.test(to) ? 410 : 200; res.end('{}'); }); }).listen(0, '127.0.0.1');
await new Promise((r) => apple.once('listening', r));
const server = spawn(process.execPath, [...(own ? [join(import.meta.dirname, 'self-host/check-start.mjs'), String(PORT), dir] : [wrangler, 'dev', '--port', String(PORT), '--local-upstream', `localhost:${PORT}`, '--persist-to', dir, '--var']), 'GOOGLE_CLIENT:test-client', `GOOGLE_CERTS:http://127.0.0.1:${certs.address().port}/`, `KEY_SECRET:${randomBytes(32).toString('base64url')}`,
  `APNS_HOST:http://127.0.0.1:${apple.address().port}`, 'APNS_KEY_ID:KEY1', `APNS_KEY:${apnsKey.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')}`], at);
let log = '';
/** Straight into the database. */
const sql = (command) => {
  if (!own) return JSON.parse(execFileSync(process.execPath, [wrangler, 'd1', 'execute', 'updraft', '--local', '--persist-to', dir, '--json', '--command', command], { ...at, encoding: 'utf8' }))[0].results;
  const db = new DatabaseSync(join(dir, 'updraft.db'));
  try { return db.prepare(command).all().map((r) => ({ ...r })); } finally { db.close(); }
};
for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (log += d));

const someone = () => { const ip = randomBytes(4).join('.'); return { 'cf-connecting-ip': ip, 'x-forwarded-for': ip }; }; // the limits are per address
const sha = (x) => createHash('sha256').update(x).digest();
const login = (path, data, origin = API) => fetch(`${API}/login/${path}`, { method: 'POST', headers: { origin, ...someone() }, body: JSON.stringify(data) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
const app = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, port: 5000, state: 'state-state-state-state', challenge: sha(verifier).toString('base64url') }; };
const api = (token, method, path, body, headers = {}) => fetch(`${API}/v1/${path}`, { method, body, headers: { authorization: `Bearer ${token}`, ...headers } });
const codeOf = (r) => { const u = new URL(r.redirect); assert.equal(u.origin, 'http://127.0.0.1:5000'); return u.searchParams.get('code'); };
const swap = async (code, verifier) => (await fetch(`${API}/v1/token`, { method: 'POST', body: JSON.stringify({ code, verifier, platform: 'Mac' }) })).json();
const wait = async (fn) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 200)); } throw new Error('timed out\n' + log); };
async function email(a, address) {
  const from = log.length, { id, status } = await login('email', { ...a, email: address });
  if (status !== 200) return { status };
  const file = await wait(() => log.slice(from).match(/Text:\s+(\S+\.txt)/)?.[1]);
  const text = readFileSync(file, 'utf8');
  return { id, code: text.match(/code there: (\d{6})/)[1], link: text.match(/#([\w-]{43})/)[1] };
}

try {
  await wait(() => fetch(own ? `${API}/healthz` : API).then((r) => r.status === (own ? 200 : 404), () => false));
  if (!own) for (const path of ['/', '/login', '/privacy']) assert.equal((await fetch(API + path)).status, 404); // no pages: those are the website's

  // By code: a wrong one fails, the right one works once, and only the app that started can use the result.
  const a = app(), mail = await email(a, 'Ann@Example.com');
  assert.equal((await login('email', { ...a, port: 80, email: 'ann@example.com' })).status, 400);
  assert.equal((await login('email', { ...a, email: 'ann@example.com' }, 'https://evil.example')).status, 403);
  assert.equal((await login('code', { id: mail.id, code: mail.code === '000000' ? '000001' : '000000' })).status, 400);
  const first = await login('code', { id: mail.id, code: mail.code });
  assert.equal((await login('code', { id: mail.id, code: mail.code })).status, 400);
  assert.equal((await login('confirm', { token: mail.link })).status, 400);
  const code = codeOf(first);
  const { token } = await swap(code, a.verifier);
  assert(token && !(await swap(code, a.verifier)).token);

  // By link: same account, whatever the capitals. Someone else's app can't swap the code.
  const b = app(), second = await login('confirm', { token: (await email(b, 'ann@example.com')).link });
  assert(!(await swap(codeOf(second), app().verifier)).token);
  const c = app(), token2 = (await swap(codeOf(await login('confirm', { token: (await email(c, 'ann@example.com')).link })), c.verifier)).token;
  const me = async (t) => (await api(t, 'GET', 'me')).json();
  assert.equal((await me(token)).id, (await me(token2)).id);
  assert.equal((await me(token)).devices.length, 2);

  // Too many guesses kill a code; too many emails are refused.
  const d = app(), guess = await email(d, 'bob@example.com');
  for (let i = 0; i < 5; i++) await login('code', { id: guess.id, code: 'x' });
  assert.equal((await login('code', { id: guess.id, code: guess.code })).status, 400);
  for (let i = 0; i < 4; i++) await email(d, 'bob@example.com');
  assert.equal((await email(d, 'bob@example.com')).status, 429);

  // A passkey, made and used by a tiny software authenticator.
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  let id = randomBytes(16);
  const cose = Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), Buffer.from(x, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(y, 'base64url')]);
  const auth = (flags, extra = Buffer.alloc(0)) => Buffer.concat([sha('localhost'), Buffer.from([flags, 0, 0, 0, 0]), extra]);
  const client = (type, challenge, origin = API) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const cred = (response) => ({ id: id.toString('base64url'), rawId: id.toString('base64url'), type: 'public-key', clientExtensionResults: {}, response });
  const add = async (enroll) => {
  const reg = (await login('enroll-options', { enroll })).options;
  const data = auth(0x45, Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]));
  const attestation = Buffer.concat([Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'), Buffer.from([data.length]), data]);
  return login('enroll', { enroll, response: cred({ clientDataJSON: client('webauthn.create', reg.challenge).toString('base64url'), attestationObject: attestation.toString('base64url'), transports: ['internal'] }) });
  };
  const made = await add(second.enroll);
  assert.equal(made.status, 200, made.error);
  const withKey = async (origin) => {
    const e = app(), { id: attempt, options } = await login('passkey-options', e);
    const cd = client('webauthn.get', options.challenge, origin), ad = auth(0x05);
    const signature = sign('sha256', Buffer.concat([ad, sha(cd)]), privateKey);
    return [e, await login('passkey', { id: attempt, response: cred({ clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: signature.toString('base64url') }) })];
  };
  assert.equal((await withKey('https://evil.example'))[1].status, 400);
  const [e, keyed] = await withKey();
  assert.equal(keyed.status, 200, keyed.error);
  const token3 = (await swap(codeOf(keyed), e.verifier)).token;
  assert.equal((await me(token3)).email, 'ann@example.com');
  assert.equal((await me(token3)).passkeys.length, 1);

  // A second one, added from the app. Both sign in; removing one leaves the other.
  const more = new URL((await (await api(token3, 'POST', 'passkeys')).json()).url), old = id;
  assert.equal(more.pathname, '/login/add');
  id = Buffer.alloc(16, 0xff); // an id with _ in it
  assert.equal((await add(more.hash.slice(1))).status, 200);
  assert.notEqual((await add(more.hash.slice(1)).catch(() => ({}))).status, 200); // works once
  const keys = (await me(token3)).passkeys;
  assert.deepEqual(keys.map((k) => k.id).sort(), [old, id].map((k) => k.toString('base64url')).sort());
  for (const k of [old, id]) { const now = id; id = k; assert.equal((await withKey())[1].status, 200); id = now; }
  assert.equal((await api(token3, 'DELETE', `passkeys/${old.toString('base64url')}`)).status, 200);
  assert.deepEqual((await me(token3)).passkeys.map((k) => k.id), [id.toString('base64url')]);

  // Google: same account as the email, and only with a genuine, fresh token meant for us.
  const viaGoogle = async (change = {}, key = google.privateKey) => {
    const g = app(), { url: to } = await login('google', g), q = new URL(to).searchParams;
    assert.equal(q.get('redirect_uri'), `${API}/login/google-return`);
    const part = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const claims = { iss: 'https://accounts.google.com', aud: 'test-client', nonce: q.get('nonce'), exp: Date.now() / 1000 + 60, email: 'Ann@example.com', email_verified: true, ...change };
    const text = `${part({ alg: 'RS256', kid: 'k1' })}.${part(claims)}`;
    const back = () => fetch(`${API}/login/google-return`, { method: 'POST', redirect: 'manual', headers: { origin: 'https://accounts.google.com', ...someone() },
      body: new URLSearchParams({ state: q.get('state'), id_token: `${text}.${sign('sha256', Buffer.from(text), key).toString('base64url')}` }) }).then((r) => r.headers.get('location'));
    return { g, to: await back(), again: await back() };
  };
  const good = await viaGoogle();
  const token4 = (await swap(codeOf({ redirect: good.to }), good.g.verifier)).token;
  assert.equal((await me(token4)).id, (await me(token)).id);
  assert.match(good.again, /^\/login\?error=google$/); // works once
  await api(token4, 'DELETE', `devices/${(await me(token4)).device}`);
  const bad = [[{ aud: 'other' }], [{ nonce: 'x' }], [{ exp: 1 }], [{ email_verified: false }], [{ iss: 'https://evil.example' }], [{}, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey]];
  for (const b of bad) assert.match((await viaGoogle(...b)).to, /^\/login\?port=5000.*error=google$/);

  // The account key's fingerprint is set once, and nothing can be uploaded before that.
  assert.equal((await api(token, 'PUT', 'blobs/settings', 'x', { 'if-match': '0' })).status, 409);
  const key = (t) => api(t, 'POST', 'key', JSON.stringify({ check: 'a'.repeat(64) }));
  assert.deepEqual((await Promise.all([key(token), key(token2)])).map((r) => r.status).sort(), [200, 409]);

  // Synced data: an upload has to build on the newest version; of two at once, one wins.
  const put = (t, base, text) => api(t, 'PUT', 'blobs/settings', text, { 'if-match': String(base) });
  assert.equal((await api(token, 'GET', 'blobs/settings')).status, 204);
  assert.deepEqual((await Promise.all([put(token, 0, 'one'), put(token2, 0, 'two')])).map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual((await Promise.all([put(token, 1, 'three'), put(token2, 1, 'four')])).map((r) => r.status).sort(), [200, 409]);
  const got = await api(token, 'GET', 'blobs/settings');
  assert.equal(got.headers.get('x-version'), '2');
  assert(['three', 'four'].includes(await got.text()));
  assert.equal((await api(token, 'GET', 'blobs/settings?have=2')).status, 204);
  assert.equal((await put(token, 2, 'x'.repeat(1.1e6))).status, 413);
  assert.equal((await api(token, 'GET', 'blobs/other')).status, 404);

  // Chats: stored by id, a stale computer can't overwrite, and they can be removed.
  const chat = 'blobs/chat-' + crypto.randomUUID(), send = (t, base, text) => api(t, 'PUT', chat, text, { 'if-match': String(base) });
  assert.equal((await send(token, 0, 'turn 1')).status, 200);
  assert.equal((await send(token2, 1, 'turn 2')).status, 200);
  assert.equal((await send(token, 1, 'late')).status, 409);
  assert.equal(await (await api(token, 'GET', chat)).text(), 'turn 2');
  assert.equal((await api(token, 'PUT', 'blobs/chat-nope', 'x', { 'if-match': '0' })).status, 404);
  assert.equal((await api(token, 'DELETE', 'blobs/settings')).status, 404);
  assert.equal((await api(token, 'DELETE', chat)).status, 200);
  assert.equal((await api(token, 'GET', chat)).headers.get('x-version'), '0');

  // A project's changes on their way: what was there is dropped first, even if that is nothing.
  const move = 'blobs/move-' + crypto.randomUUID();
  for (const text of ['x', 'y'.repeat(3e5)]) {
    assert.equal((await api(token, 'DELETE', move)).status, 200);
    assert.equal((await api(token, 'PUT', move, text, { 'if-match': '0' })).status, 200);
    assert.equal(await (await api(token2, 'GET', move)).text(), text);
  }

  // The live link: who is online, messages to one or all others, a ticket works once, signing a computer out cuts it off.
  const link = async (t) => {
    const { url } = await (await api(t, 'POST', 'live')).json(), ws = new WebSocket(url), got = [];
    ws.addEventListener('message', (e) => got.push(e.data));
    ws.addEventListener('close', (e) => { ws.code = e.code; });
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('refused')); });
    return { url, ws, got, next: (test) => wait(() => got.map((x) => (x === 'pong' ? x : JSON.parse(x))).find(test)) };
  };
  const [idA, idB] = [(await me(token)).device, (await me(token3)).device];
  const A = await link(token), B = await link(token3);
  await A.next((x) => x.online?.length === 2 && x.online.includes(idB));
  A.ws.send(JSON.stringify({ to: idB, data: 'for b' }));
  assert.deepEqual(await B.next((x) => x.data === 'for b'), { from: idA, data: 'for b' });
  B.ws.send('not json');
  B.ws.send(JSON.stringify({ data: 'for all' }));
  await A.next((x) => x.data === 'for all');
  A.ws.send('ping');
  await A.next((x) => x === 'pong');
  assert(!B.got.some((x) => x.includes('for all')));
  await assert.rejects(new Promise((ok, no) => { const ws = new WebSocket(A.url); ws.onopen = ok; ws.onerror = () => no(new Error('refused')); }));
  const A2 = await link(token); // opened again: the old one closes
  await wait(() => A.ws.code === 4000);
  B.ws.close();
  await A2.next((x) => x.online?.length === 1 && x.online[0] === idA);

  // A reset drops the data.
  await api(token, 'DELETE', 'key');
  assert.equal((await api(token, 'GET', 'blobs/settings')).headers.get('x-version'), '0');

  // Simple sync: the server keeps the key, readable only with its own secret. Signing in is enough to get it and join in.
  const real = randomBytes(32).toString('hex'), check = sha(Buffer.concat([Buffer.from('updraft account key'), Buffer.from(real, 'hex')])).toString('hex');
  const setKey = async (t, method, b) => (await api(t, method, 'key', JSON.stringify(b))).status;
  const getKey = async (t) => (await (await api(t, 'GET', 'key')).json()).key;
  const yes = async (t, who) => (await api(t, 'POST', `devices/${who}`)).status;
  const statuses = (t, name) => Promise.all([api(t, 'PUT', `blobs/${name}`, 'x', { 'if-match': '0' }), api(t, 'POST', 'live')]).then((all) => all.map((r) => r.status));
  assert.equal(await setKey(token, 'POST', { check, key: 'b'.repeat(64) }), 400); // not the key it says it is
  assert.equal(await setKey(token, 'POST', { check, key: real }), 200);
  assert.equal(await getKey(token2), real);
  const id2 = (await me(token2)).device, stored = () => sql("SELECT key_copy FROM users WHERE email = 'ann@example.com'")[0].key_copy;
  assert(stored() && !stored().includes(real) && !Buffer.from(stored(), 'base64url').includes(Buffer.from(real, 'hex')));
  assert.deepEqual(await statuses(token2, 'settings'), [200, 200]);
  assert((await me(token)).devices.every((x) => x.approved)); // for apps up to 26.1.48, which wait for it
  assert.equal(await yes(token, id2), 200);

  // In a browser on our website: the token is a cookie that only counts there. Signing out ends it.
  const w = { ...app(), web: 1 }; delete w.port;
  const wmail = await email(w, 'ann@example.com'), won = new URL((await login('code', { id: wmail.id, code: wmail.code })).redirect, API);
  assert.equal(won.pathname, '/login/done');
  const session = (verifier, origin = API) => fetch(`${API}/login/session`, { method: 'POST', headers: { origin, ...someone() }, body: JSON.stringify({ code: won.searchParams.get('code'), verifier }) });
  assert.equal((await session(w.verifier, 'https://evil.example')).status, 403);
  const inside = await session(w.verifier), set = inside.headers.get('set-cookie');
  assert.deepEqual([inside.status, await inside.json()], [200, {}]); // the page never sees the token
  assert.match(set, /^__Host-updraft=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  const jar = set.split(';')[0], web = (method, path, headers = {}, body) => fetch(`${API}/${path}`, { method, body, headers: { cookie: jar, ...headers } });
  const wme = await (await web('GET', 'v1/me')).json();
  assert.deepEqual((({ platform, approved }) => [platform, approved])(wme.devices.find((x) => x.id === wme.device)), ['Web', true]);
  assert.equal((await web('PATCH', 'v1/me', {}, '{"name":"x"}')).status, 401); // no origin
  assert.equal((await web('PATCH', 'v1/me', { origin: 'https://evil.example' }, '{"name":"x"}')).status, 401);
  assert.equal((await web('PATCH', 'v1/me', { origin: API }, '{"name":"Ann"}')).status, 200);
  assert.equal((await api(jar.split('=')[1], 'GET', 'me')).status, 401); // no use as an app's token
  assert.equal((await web('POST', 'v1/live', { origin: API })).status, 200);
  assert.match((await web('POST', 'login/out', { origin: API })).headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await web('GET', 'v1/me')).status, 401);

  // Enhanced Protection: the server has no key. Back to simple needs the real one.
  await api(token, 'DELETE', 'key');
  assert.equal(await setKey(token, 'POST', { check }), 200);
  assert.equal(await getKey(token), null);
  assert.equal((await me(token3)).simple, false);
  assert.deepEqual(await statuses(token3, 'files'), [200, 200]);
  assert.equal(await setKey(token2, 'PUT', { check }), 400);
  assert.equal(await setKey(token2, 'PUT', { check, key: 'b'.repeat(64) }), 400);
  assert.equal(await setKey(token2, 'PUT', { check, key: real }), 200);
  assert.equal(await setKey(token2, 'PUT', { check, key: real }), 409);

  // The iPhone app: its sheet waits for updraft://, the email has only a code.
  const ph = app(); delete ph.port; ph.phone = 1;
  const before = log.length, sent = await login('email', { ...ph, email: 'ann@example.com' });
  assert.equal(sent.status, 200, sent.error);
  const letter = readFileSync(await wait(() => log.slice(before).match(/Text:\s+(\S+\.txt)/)?.[1]), 'utf8');
  assert(!letter.includes('http'));
  const inn = await login('code', { id: sent.id, code: letter.match(/phone: (\d{6})/)[1] }), back = new URL(inn.redirect);
  assert.equal(back.protocol, 'updraft:');
  const phone = (await (await fetch(`${API}/v1/token`, { method: 'POST', body: JSON.stringify({ code: back.searchParams.get('code'), verifier: ph.verifier, platform: 'iPhone' }) })).json()).token;
  const phoneId = (await me(phone)).device;
  assert.equal((await me(phone)).devices.find((x) => x.id === phoneId).platform, 'iPhone');

  // Notifications: only kinds it wants, sealed; a phone that is gone is forgotten.
  const reg = async (t, b) => (await api(t, 'PUT', 'push', JSON.stringify(b))).status, push = async (t, b) => (await api(t, 'POST', 'push', JSON.stringify({ chat: 'c-1', sealed: 'abc=', ...b }))).status;
  assert.equal(await reg(phone, { token: 'a'.repeat(64), wants: ['nope'] }), 400);
  assert.equal(await reg(phone, { token: '../evil', wants: [] }), 400);
  assert.equal(await reg(phone, { token: 'a'.repeat(64), wants: ['ask', 'reset'] }), 200);
  assert.equal(await reg(token3, { token: 'd'.repeat(64), wants: ['ask'] }), 200);
  assert.equal(await push(token2, { kind: 'reset' }), 400);
  assert.equal(await push(token2, { kind: 'done' }), 200);
  assert.equal(pushed.length, 0);
  assert.equal(await push(token2, { kind: 'ask' }), 200);
  const gotIt = pushed.find((x) => x.to === 'a'.repeat(64)), [jh, jc, js] = gotIt.auth.split(' ')[1].split('.');
  assert.deepEqual([pushed.length, gotIt.sealed, gotIt.chat, gotIt.topic, gotIt.aps['mutable-content']], [2, 'abc=', 'c-1', 'com.buildwithupdraft.ios', 1]);
  assert(verify('sha256', Buffer.from(`${jh}.${jc}`), { key: apnsKey.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(js, 'base64url')));
  pushed.length = 0;
  await push(token2, { kind: 'ask' });
  assert.deepEqual(pushed.map((x) => x.to), ['a'.repeat(64)]);
  // Limits starting over: told at that moment, once, whoever is online. Times gone by don't count.
  pushed.length = 0;
  const soon = Date.now() / 1000 + 2;
  assert.equal((await api(token2, 'POST', 'limits', JSON.stringify({ five_hour: soon, seven_day: 1 }))).status, 200);
  await wait(() => pushed.length);
  assert(Date.now() / 1000 >= soon - 0.05);
  assert.match(pushed[0].aps.alert.body, /5-hour/);
  await api(token2, 'POST', 'limits', JSON.stringify({ five_hour: soon }));
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(pushed.length, 1);
  await api(phone, 'DELETE', `devices/${phoneId}`);
  await api(token2, 'DELETE', 'key');

  // Picture: only real images.
  assert.equal((await api(token, 'PUT', 'avatar', '<svg onload=alert(1)>')).status, 400);
  assert.equal((await api(token, 'PUT', 'avatar', Buffer.from('89504e470d0a1a0a', 'hex'))).status, 200);
  assert.equal((await api(token2, 'GET', 'avatar')).headers.get('content-type'), 'image/png');

  // Another account sees none of it and can't remove its devices.
  const f = app(), other = (await swap(codeOf(await login('confirm', { token: (await email(f, 'eve@example.com')).link })), f.verifier)).token;
  assert.equal((await api(other, 'GET', 'avatar')).status, 404);
  const ann = await me(token), mine = ann.devices.find((x) => x.id !== ann.device).id;
  await api(other, 'DELETE', `devices/${mine}`);
  await api(other, 'DELETE', `passkeys/${id.toString('base64url')}`);
  assert.equal((await me(token)).passkeys.length, 1);
  assert.equal((await me(token)).devices.length, 3);
  const t2 = (await me(token2)).device === mine ? token2 : token3, cut = await link(t2), eve = await link(other);
  eve.ws.send(JSON.stringify({ to: ann.device, data: 'evil' }));
  await api(token, 'DELETE', `devices/${mine}`);
  await wait(() => cut.ws.code === 4001);
  assert(!A2.got.some((x) => x.includes('evil')));
  assert.equal((await me(token)).devices.length, 2);

  // New versions: anyone can download them, only a publisher can put them there, and only upwards.
  const up = (t, method, path, data) => api(t, method, `updates/mac-arm64${path}`, data), hash = 'a'.repeat(64);
  const sig = 'A'.repeat(86) + '==', out = (t, version, more = { sig }) => up(t, 'POST', '', JSON.stringify({ version, sha256: hash, size: 9, ...more }));
  const look = async (have = '') => (await fetch(`${API}/v1/updates/mac-arm64?have=${have}`)).json();
  assert.deepEqual(await look(), {});
  assert.equal((await up(token, 'PUT', '/26.2.0/full', 'x')).status, 403);
  assert.equal((await out(token, '26.2.0')).status, 403);
  assert.equal((await fetch(`${API}/v1/updates/mac-arm64/26.2.0/full`, { method: 'PUT', body: 'x' })).status, 401);
  sql("UPDATE users SET publisher = 1 WHERE email = 'ann@example.com'");
  assert.deepEqual([(await me(token)).publisher, (await me(other)).publisher], [true, false]); // who sees Publish in Settings
  assert.equal((await out(token, '26.2.0')).status, 400); // no files yet
  for (const bad of ['/../full', '/26.2.0/latest.json', '/26.2.0/from-x', '/x/full']) assert((await up(token, 'PUT', bad, 'x')).status >= 400);
  const publish = async (v, files) => { for (const [f, text] of Object.entries(files)) assert.equal((await up(token, 'PUT', `/${v}/${f}`, text)).status, 200); return (await out(token, v)).status; };
  await up(token, 'PUT', '/26.2.9/full', 'nine');
  assert.equal((await out(token, '26.2.9', {})).status, 400); // unsigned
  assert.equal(await publish('26.2.9', { full: 'nine' }), 200);
  assert.equal((await look()).sig, sig); // the app checks it
  assert.equal((await look('26.2.0')).get, 'full');
  await up(token, 'PUT', '/26.2.10/full', 'ten');
  assert.equal((await look()).version, '26.2.9'); // uploaded, not out yet
  assert.equal(await publish('26.2.10', { full: 'ten', 'from-26.2.9': 'd' }), 200);
  assert.deepEqual((({ version, get, bytes }) => [version, get, bytes])(await look('26.2.9')), ['26.2.10', 'from-26.2.9', 1]);
  assert.equal((await look('constructor')).get, 'full');
  assert.equal(await (await fetch(`${API}/v1/updates/mac-arm64/26.2.10/from-26.2.9`)).text(), 'd');
  for (const v of ['26.2.10', '26.2.9']) { assert.equal((await out(token, v)).status, 409); assert.equal((await up(token, 'PUT', `/${v}/full`, 'evil')).status, 409); }
  for (const v of ['26.3.0', '26.3.1', '26.3.2', '26.3.3']) assert.equal(await publish(v, { full: v }), 200);
  assert.deepEqual((await look()).versions.map((x) => x.version), ['26.3.3', '26.3.2', '26.3.1', '26.3.0', '26.2.10']);
  assert.equal((await fetch(`${API}/v1/updates/mac-arm64/26.2.9/full`)).status, 404); // too old
  assert.equal((await fetch(`${API}/v1/updates/linux`)).status, 404);

  // Anonymous counts: added to totals, anything unexpected is refused whole.
  const row = { harness: 'claude', model: 'claude-opus-5-5', effort: 'high', sessions: 1, turns: 2, input: 3, output: 4, cacheRead: 5, cacheWrite: 6 };
  const report = { day: new Date(Date.now() - 864e5).toISOString().slice(0, 10), platform: 'Mac', version: '26.1.30', mode: 'dev', first: true, rows: [row] };
  const tell = async (b) => (await fetch(`${API}/v1/telemetry`, { method: 'POST', body: JSON.stringify({ ...report, ...b }) })).status;
  assert.equal(await tell(), 200);
  assert.equal(await tell({ first: false }), 200);
  for (const b of [{ day: '2020-01-01' }, { day: '2999-01-01' }, { day: 5 }, { platform: 'Anns-Mac' }, { version: 'x' }, { mode: 'x' }, { first: 1 }, { rows: [] }, { rows: [null] }, { rows: 'x' },
    ...[{ model: 'acme-prod' }, { harness: 'x' }, { effort: 'x' }, { turns: -1 }, { turns: 1.5 }, { input: 1e12 }, { output: '4' }].map((x) => ({ rows: [row, { ...row, ...x }] }))]) assert.equal(await tell(b), 400, JSON.stringify(b));
  assert.equal(await tell({ rows: Array(300).fill(row) }), 413);
  const totals = (table) => sql(`SELECT * FROM ${table}`);
  assert.deepEqual(totals('telemetry_days'), [{ day: report.day, platform: 'Mac', version: '26.1.30', mode: 'dev', computers: 2, first_of_month: 1 }]);
  assert.deepEqual(totals('telemetry_use'), [{ day: report.day, harness: 'claude', model: 'claude-opus-5-5', effort: 'high', sessions: 2, turns: 4, input: 6, output: 8, cache_read: 10, cache_write: 12 }]);

  // The open API: a key reads only what its computer sent for it, until that computer leaves it out or signs out.
  const open = (key, what = 'status') => fetch(`${API}/v1/${what}`, { headers: { authorization: `Bearer ${key}` } });
  const k1 = 'upd_' + 'a'.repeat(43), k2 = 'upd_' + 'b'.repeat(43), hashed = (k) => createHash('sha256').update(k).digest('base64url');
  const share = async (t, ...keys) => (await api(t, 'PUT', 'open', JSON.stringify({ keys }))).status;
  assert.equal(await share(token, { hash: hashed(k1), data: { utc_offset: 60, limits: { a: 1 } } }, { hash: hashed(k2), data: { utc_offset: 60, limits: 1, chats: 2 } }), 200);
  const { now: at1, updated, ...read } = await (await open(k1)).json();
  assert.deepEqual([read, Math.abs(at1 - Date.now() / 1000) < 60, Math.abs(updated - at1) < 60], [{ api: 1, utc_offset: 60, limits: { a: 1 } }, true, true]);
  assert.equal((await (await open(k2, 'chats')).json()).chats, 2);
  for (const [k, what, status] of [[k1, 'chats', 403], ['upd_' + 'c'.repeat(43), 'status', 401], [hashed(k1), 'status', 401], [token, 'status', 401]]) assert.equal((await open(k, what)).status, status);
  for (const bad of [{ hash: 'x', data: {} }, { hash: hashed(k1), data: { secret: 1 } }, { hash: hashed(k1), data: [] }, null]) assert.equal(await share(token, bad), 400);
  assert.equal(await share(other, { hash: hashed(k1), data: { limits: 'not yours' } }), 200); // someone else can't take over a key
  assert.deepEqual((await (await open(k1)).json()).limits, { a: 1 });
  assert.equal(await share(token, { hash: hashed(k2), data: { limits: 5 } }), 200);
  assert.deepEqual([(await open(k1)).status, (await (await open(k2)).json()).limits], [401, 5]);

  // Deleting the account signs out every device.
  assert.equal((await api(token, 'DELETE', 'me')).status, 200);
  for (const t of [token, token2, token3]) assert.equal((await api(t, 'GET', 'me')).status, 401);
  assert.equal((await open(k2)).status, 401);
  assert.equal((await me(other)).email, 'eve@example.com');
  console.log(own ? 'own server ok' : 'server ok');
} finally { server.kill(); certs.close(); apple.close(); try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch {} } // Windows may still hold the database open
