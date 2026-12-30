// What only a server of your own has: setup link, sign-in keys, invites, people, and what it refuses. npm run check:own
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addresses, start } from './server.mjs';

assert.throws(() => addresses('http://updraft.example.com'), /https/);
assert.throws(() => addresses(''), /ADDRESS/);
assert.deepEqual([...addresses('updraft.example.com, https://box.tail1.ts.net/').values()], ['https://updraft.example.com', 'https://box.tail1.ts.net']);

const data = mkdtempSync(join(tmpdir(), 'updraft-own-')), asked = [], machine = { id: 'abcdef012345' };
const MACHINES = { call: async (...a) => { asked.push(a); return a[0] === 'POST' && !a[1].slice(1).includes('/') ? machine : { machines: [machine] }; }, dropAll: async (o) => { asked.push(['drop', o]); }, terminal: (ws, owner, id) => { asked.push(['terminal', owner, id]); ws.send(Buffer.from('hi')); } };
const said = []; const { log } = console; console.log = (t) => said.push(t);
const port = 8798, API = `http://localhost:${port}`, options = { port, host: 'localhost', data, address: API, more: { MACHINES, home: 8799 } };
let s = await start(options);
const setupLink = () => said.join('\n').match(/\/login\/invite#([\w-]{43})/g)?.pop().split('#')[1];

const ip = () => ({ 'x-forwarded-for': randomBytes(4).join('.') });
const post = async (path, body, { origin = API, cookie } = {}) => { const r = await fetch(`${API}/login/${path}`, { method: 'POST', headers: { origin, ...ip(), ...(cookie && { cookie }) }, body: JSON.stringify(body) }); return { status: r.status, set: r.headers.get('set-cookie'), ...(await r.json()) }; };
const web = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, web: 1, state: 's'.repeat(24), challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const pair = () => { const k = generateKeyPairSync('ed25519'), key = k.publicKey.export({ format: 'jwk' }).x; return { key, sign: (what, challenge, origin = API) => sign(null, Buffer.from(`updraft ${what}\n${origin}\n${challenge}`), k.privateKey).toString('base64url') }; };
const session = async (r, a) => { assert.equal(r.status, 200, r.error); const got = await post('session', { code: new URL(r.redirect, API).searchParams.get('code'), verifier: a.verifier }); assert.equal(got.status, 200); return got.set.split(';')[0]; };
const v1 = async (cookie, method, path, body, origin = API) => { const r = await fetch(`${API}/v1/${path}`, { method, headers: { cookie, origin, ...ip() }, ...(body && { body: JSON.stringify(body) }) }); return { status: r.status, ...(await r.json()) }; };
const useInvite = async (token, k = pair()) => { const a = web(); return { k, cookie: await session(await post('invite', { ...a, token, key: k.key, sig: k.sign('new key', token) }), a) }; };
const withKey = async (k, change = {}) => { const a = web(), { id, challenge } = await post('key-options', a); return [a, await post('key', { id, key: k.key, sig: k.sign('sign-in', challenge), ...change }), { id, challenge }]; };

try {
  // The first start says how to get in. The link is new at every start until someone used it, and then never comes back.
  const first = setupLink();
  assert.equal((await post('invite-look', { token: first })).name, 'Owner');
  await s.stop(); s = await start(options);
  const token = setupLink();
  assert.notEqual(token, first);
  assert.equal((await post('invite-look', { token: first })).status, 400);
  const other = pair(), a = web();
  assert.equal((await post('invite', { ...a, token, key: other.key, sig: pair().sign('new key', token) })).status, 400); // doesn't use it up
  const owner = await useInvite(token);
  assert.equal((await post('invite', { ...a, token, key: other.key, sig: other.sign('new key', token) })).status, 400);
  said.length = 0; await s.stop(); s = await start(options);
  assert.equal(setupLink(), undefined);
  assert.equal((await v1(owner.cookie, 'GET', 'own')).admin, true); // still signed in after a restart

  // The key: right one in, anything else out, and a signature is good once, here only.
  const [b, good, used] = await withKey(owner.k);
  await session(good, b);
  assert.equal((await post('key', { id: used.id, key: owner.k.key, sig: owner.k.sign('sign-in', used.challenge) })).status, 400);
  assert.equal((await withKey(other))[1].status, 400); // unknown key
  assert.equal((await withKey(owner.k, { sig: other.sign('sign-in', 'x') }))[1].status, 400);
  for (const bad of [{ key: null }, { sig: 5 }, { key: 'x' }]) assert.equal((await withKey(owner.k, bad))[1].status, 400);
  { const o = web(), { id, challenge } = await post('key-options', o);
    assert.equal((await post('key', { id, key: owner.k.key, sig: owner.k.sign('sign-in', challenge, 'https://evil.example') })).status, 400); }
  // Nobody can sign up or in any other way.
  for (const step of ['email', 'code', 'confirm', 'google']) assert.equal((await post(step, { ...web(), email: 'a@b.co' })).status, 404);

  // What only Updraft's cloud does isn't there at all.
  for (const [method, path] of [['POST', 'telemetry'], ['GET', 'updates/win-x64'], ['PUT', 'updates/win-x64/99.0/full'], ['POST', 'updates/win-x64']]) assert.equal((await v1(owner.cookie, method, path, method === 'GET' ? undefined : {})).status, 404);

  // The app: a browser that is signed in lets it in, but only from our page and with a click there.
  const app = { port: 5000, state: 's'.repeat(24), challenge: web().challenge };
  assert.match((await post('continue', app, { cookie: owner.cookie })).redirect, /^http:\/\/127\.0\.0\.1:5000\/\?code=/);
  assert.equal((await post('continue', app)).status, 401);
  assert.equal((await post('continue', app, { cookie: owner.cookie, origin: 'https://evil.example' })).status, 403);
  assert.deepEqual([(await post('who', {}, { cookie: owner.cookie })).name, (await post('who', {})).name], ['Owner', undefined]);

  // Another device, with a link that works once.
  const join1 = (await v1(owner.cookie, 'POST', 'own/link', {})).url.split('#')[1], j = web();
  const second = await session(await post('join', { ...j, token: join1 }), j);
  assert.equal((await post('join', { ...web(), token: join1 })).status, 400);
  assert.equal((await v1(second, 'GET', 'me')).devices.length, 3);

  // People: only an admin sees or changes them.
  const made = await v1(owner.cookie, 'POST', 'own/people', { name: 'Anna' });
  assert.equal((await v1(owner.cookie, 'POST', 'own/people', { name: 'anna' })).status, 409);
  for (const name of ['', '<b>x', 'x'.repeat(41), null]) assert.equal((await v1(owner.cookie, 'POST', 'own/people', { name })).status, 400);
  const anna = await useInvite(made.url.split('#')[1]);
  for (const [m, p] of [['GET', 'people'], ['POST', 'people'], ['GET', 'status'], ['POST', `people/${made.id}/link`], ['DELETE', `people/${made.id}`]]) assert.equal((await v1(anna.cookie, m, `own/${p}`, m === 'GET' ? undefined : { name: 'Eve', admin: true })).status, 403);
  assert.equal((await v1(owner.cookie, 'POST', 'own/people', { name: 'Eve' }, 'https://evil.example')).status, 401);
  const ownerId = (await v1(owner.cookie, 'GET', 'me')).id;
  assert.equal((await v1(owner.cookie, 'POST', 'own/name', { name: 'anna' })).status, 409);
  assert.equal((await v1(owner.cookie, 'POST', 'own/name', { name: '<b>x' })).status, 400);
  assert.equal((await v1(owner.cookie, 'POST', 'own/name', { name: 'Olga' })).status, 200);
  assert.equal((await v1(owner.cookie, 'GET', 'own')).name, 'Olga');
  assert.equal((await v1(owner.cookie, 'POST', 'own/name', { name: 'Owner' })).status, 200);
  assert.equal((await v1(owner.cookie, 'DELETE', `own/people/${ownerId}`)).status, 409);
  assert((await v1(owner.cookie, 'GET', 'own/status')).free > 0);

  // Keys: the last one stays, and one person's can't be removed by another.
  const mine = (await v1(anna.cookie, 'GET', 'own')).keys[0].id, more = pair(), annaId = made.id;
  assert.equal((await v1(anna.cookie, 'DELETE', `own/keys/${mine}`)).status, 409);
  assert.equal((await v1(anna.cookie, 'POST', 'own/keys', { key: more.key, sig: more.sign('new key', ownerId) })).status, 400);
  assert.equal((await v1(anna.cookie, 'POST', 'own/keys', { key: more.key, sig: more.sign('new key', annaId) })).status, 200);
  assert.equal((await v1(owner.cookie, 'DELETE', `own/keys/${mine}`)).status, 409);
  assert.equal((await v1(anna.cookie, 'DELETE', `own/keys/${mine}`)).status, 200);
  assert.equal((await withKey(anna.k))[1].status, 400);
  assert.equal((await withKey(more))[1].status, 200);

  // Machines: the owner is always who is signed in; the terminal needs a ticket, our page, and ends when that device is signed out.
  await v1(anna.cookie, 'POST', 'own/machines', { name: 'Box', owner: ownerId });
  const made1 = asked.pop();
  assert.match(made1[2].token, /^[\w-]{43}$/); // the machine's own sign-in
  assert.deepEqual([made1[0], made1[1], made1[2].name, Object.keys(made1[2]).length], ['POST', `/${annaId}`, 'Box', 2]);
  assert.equal((await v1(anna.cookie, 'POST', `own/machines/..%2f${ownerId}/start`, {})).status, 404);
  const ticket = async () => (await v1(anna.cookie, 'POST', `own/machines/${machine.id}/terminal`, {})).url;
  const dial = (url, origin) => new Promise((ok) => { const u = new URL(url), r = request({ port, host: 'localhost', path: u.pathname + u.search, headers: { host: u.host, origin, connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': 13, 'sec-websocket-key': randomBytes(16).toString('base64') } }); r.on('upgrade', (_, sock) => ok([101, sock])).on('response', (x) => ok([x.statusCode])).end(); });
  assert.equal((await dial(await ticket(), 'https://evil.example'))[0], 403);
  const t = await ticket(), [status, line] = await dial(t, API);
  assert.equal(status, 101); assert.deepEqual(asked.pop(), ['terminal', annaId, machine.id]);
  assert.equal((await dial(t, API))[0], 401); // once
  const cut = new Promise((r) => line.on('close', r).on('end', r).resume());

  // A new link locks the old key and every device out; removing takes everything along.
  const again = (await v1(owner.cookie, 'POST', `own/people/${annaId}/link`, {})).url.split('#')[1];
  await cut;
  assert.equal((await v1(anna.cookie, 'GET', 'me')).status, 401);
  assert.equal((await withKey(more))[1].status, 400);
  const back = await useInvite(again);
  assert.equal((await v1(back.cookie, 'GET', 'me')).id, annaId);
  assert.equal((await v1(owner.cookie, 'DELETE', `own/people/${annaId}`)).status, 200);
  assert.deepEqual(asked.pop(), ['drop', annaId]);
  assert.equal((await v1(back.cookie, 'GET', 'me')).status, 401);
  assert.deepEqual((await v1(owner.cookie, 'GET', 'own/people')).people.map((p) => p.name), ['Owner']);

  // A machine has an account of its own. With its token you get that account's sync and nothing of its owner's, and can't manage anything.
  {
  asked.length = 0;
  assert.equal((await v1(owner.cookie, 'POST', 'own/machines', { name: 'Website' })).id, machine.id);
  const boxToken = asked.pop()[2].token, HOME = 'http://localhost:8799';
  const as = async (token, method, path, body, at = API) => { const r = await fetch(`${at}/v1/${path}`, { method, headers: { authorization: `Bearer ${token}`, ...ip() }, ...(body && { body: JSON.stringify(body) }) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  const box = await as(boxToken, 'GET', 'me', null, HOME), boss = await v1(owner.cookie, 'GET', 'me');
  assert.deepEqual([box.name, box.devices.map((d) => d.platform)], ['Website', ['Machine']]);
  assert.notEqual(box.id, boss.id);
  for (const [m, p] of [['GET', 'own'], ['GET', 'own/machines'], ['POST', 'own/machines'], ['POST', 'own/link'], ['POST', 'own/name'], ['GET', 'own/people'], ['DELETE', 'me'], ['DELETE', 'key'], ['PUT', 'key'], ['DELETE', `devices/${box.device}`], ['POST', 'passkeys'], ['PUT', 'open'], ['PATCH', 'me']])
    assert.equal((await as(boxToken, m, p)).status, 403, `${m} ${p}`);
  for (const p of ['/login', '/server', '/healthz', '/v1/own', '/v1/own/people', '/login/who', '/v1/../server']) assert.equal((await fetch(HOME + p)).status, 404, p); // the machines' door has nothing else
  assert.match((await as(boxToken, 'POST', 'live', null, HOME)).url, /^ws:\/\/10\.0\.2\.2:8787\/v1\/live/);
  assert.ok(!(await v1(owner.cookie, 'GET', 'own/people')).people.some((p) => p.name === 'Website'));
  // An app is let in by a link that works once. It isn't in the owner's account either, and only the owner can make such a link.
  const link = (await v1(owner.cookie, 'POST', `own/machines/${machine.id}/connect`)).url.split('#')[1];
  const app = await as(null, 'POST', 'connect', { token: link, platform: 'Windows' });
  assert.deepEqual([app.status, app.name, app.machine], [200, 'Website', machine.id]);
  assert.equal((await as(null, 'POST', 'connect', { token: link, platform: 'Windows' })).status, 400);
  assert.equal((await as(null, 'POST', 'connect', { token: (await v1(owner.cookie, 'POST', `own/machines/${machine.id}/connect`)).url.split('#')[1], platform: 'Machine' })).status, 400);
  assert.equal((await as(app.token, 'GET', 'me')).id, box.id);
  assert.equal((await as(app.token, 'GET', 'own')).status, 404);
  const phoneOf = await as(app.token, 'POST', 'sibling', { platform: 'iPhone' }); // the same person's phone, with a sign-in of its own
  assert.equal((await as(phoneOf.token, 'GET', 'me')).id, box.id);
  assert.deepEqual([(await as(boxToken, 'POST', 'sibling', { platform: 'iPhone' })).status, (await as(app.token, 'POST', 'sibling', { platform: 'Machine' })).status, (await v1(owner.cookie, 'POST', 'sibling', { platform: 'Mac' })).status], [403, 400, 400]);
  // A connected server: may run this person's machines and nothing else, and is not in their account's place.
  const runsLink = (await v1(owner.cookie, 'POST', 'own/machines/link', {})).url.split('#')[1], runs = await as(null, 'POST', 'connect', { token: runsLink, platform: 'Windows' });
  assert.deepEqual([runs.status, runs.server, runs.machine], [200, boss.id, undefined]);
  assert.equal((await as(null, 'POST', 'connect', { token: runsLink, platform: 'Windows' })).status, 400);
  assert.equal((await as(boxToken, 'POST', 'own/machines/link', {})).status, 403);
  assert.equal((await as(app.token, 'POST', 'own/machines/link', {})).status, 404);
  const runs2 = await as(runs.token, 'POST', 'sibling', { platform: 'iPhone' });
  for (const t of [runs.token, runs2.token]) {
    assert.equal((await as(t, 'GET', 'own/machines')).status, 200);
    for (const [m, p] of [['GET', 'own'], ['POST', 'own/link'], ['POST', 'own/keys'], ['GET', 'own/people'], ['POST', 'own/machines/link'], ['POST', `own/machines/${machine.id}/terminal`], ['GET', 'blobs/board'], ['PUT', 'blobs/board'], ['GET', 'key'], ['PUT', 'key'], ['DELETE', 'key'], ['DELETE', 'me'], ['POST', 'live'], ['POST', 'passkeys'], ['DELETE', `devices/${boss.device}`], ['GET', 'own/machines/../people'], ['GET', 'own/machines?x=1/../../people']])
      { const r = await as(t, m, p); assert.ok(r.status === 403 || (r.status === 200 && r.machines), `${m} ${p} gave ${r.status}`); }
    assert.equal((await as(t, 'POST', `own/machines/${machine.id}/connect`)).status, 200);
  }
  const ben = await useInvite((await v1(owner.cookie, 'POST', 'own/people', { name: 'Ben' })).url.split('#')[1]);
  assert.equal((await v1(ben.cookie, 'POST', `own/machines/${machine.id}/connect`)).status, 404);
  assert.equal((await v1(owner.cookie, 'POST', `own/machines/${machine.id}/disconnect`)).status, 200);
  assert.deepEqual([(await as(app.token, 'GET', 'me')).status, (await as(boxToken, 'GET', 'me')).status, (await as(phoneOf.token, 'GET', 'me')).status], [401, 200, 401]);
  assert.equal((await v1(owner.cookie, 'DELETE', `own/machines/${machine.id}`)).status, 200);
  assert.equal((await as(boxToken, 'GET', 'me')).status, 401);
  }

  // What isn't ours: another address, paths outside the pages, files of the server itself, too much data.
  const raw = (path, host = `localhost:${port}`) => new Promise((ok) => { const c = connect(port, 'localhost', () => c.write(`GET ${path} HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n\r\n`)); let r = ''; c.on('data', (d) => (r += d)).on('close', () => ok(r)); });
  assert.match(await raw('/server', 'evil.example'), /^HTTP\/1.1 421/);
  for (const p of ['/app/../../../server/self-host/server.mjs', '/app/..%2f..%2f..%2fpackage.json', '/fonts/..%5c..%5csrc%5cindex.js', '/app/%00', '//evil.example/server', '/index.html', '/setup.html', '/app/.env', '/secret.key']) assert.match(await raw(p), /^HTTP\/1.1 (404|421|400)/, p);
  assert.match(await raw('/server'), /content-security-policy: default-src 'none'/);
  assert.match(await raw('/login'), /data-own/);
  assert.equal((await fetch(`${API}/login/key-options`, { method: 'POST', headers: { origin: API, ...ip() }, body: 'x'.repeat(70e3) })).status, 413);
  // An upload that stops halfway leaves nothing behind.
  const phone = web(), appToken = await (async () => { const r = await post('continue', { port: 5000, state: phone.state, challenge: phone.challenge }, { cookie: owner.cookie }); return (await (await fetch(`${API}/v1/token`, { method: 'POST', headers: ip(), body: JSON.stringify({ code: new URL(r.redirect).searchParams.get('code'), verifier: phone.verifier, platform: 'Windows' }) })).json()).token; })();
  await fetch(`${API}/v1/key`, { method: 'POST', headers: { authorization: `Bearer ${appToken}` }, body: JSON.stringify({ check: 'a'.repeat(64) }) });
  await new Promise((ok) => { const c = connect(port, 'localhost', () => { c.write(`PUT /v1/blobs/settings HTTP/1.1\r\nhost: localhost:${port}\r\nauthorization: Bearer ${appToken}\r\nif-match: 0\r\ncontent-length: 1000\r\n\r\nhalf`); setTimeout(() => { c.destroy(); ok(); }, 300); }); });
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(readdirSync(join(data, 'files/tmp')), []);
  const got = await fetch(`${API}/v1/blobs/settings`, { headers: { authorization: `Bearer ${appToken}` } });
  assert.deepEqual([got.status, got.headers.get('x-version')], [204, '0']);
  // Guessing runs into a wall, whatever address someone claims to have: only the last one, added by the proxy, counts.
  const tries = []; for (let i = 0; i < 40; i++) tries.push((await fetch(`${API}/login/who`, { method: 'POST', headers: { origin: API, 'cf-connecting-ip': `1.1.1.${i}`, 'x-forwarded-for': `9.9.9.${i}, 7.7.7.7` }, body: '{}' })).status);
  assert.deepEqual([tries[0], tries.at(-1)], [200, 429]);
  log('own server: sign-in keys and people ok');
} finally { console.log = log; await s.stop(); rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
