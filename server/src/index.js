// Updraft's server: accounts, devices and encrypted sync storage. The plan behind it is docs/architecture/sync.md.
// It has no pages: people only see buildwithupdraft.com (website/), which has the sign-in page and passes its requests on to here.
// Sign-in ends on http://127.0.0.1:<port>, where the app that asked is listening. The app then swaps the code it got for a device
// token, proving with PKCE that it is the one that started. A browser gets that token as a cookie its scripts can't read.
import { DurableObject } from 'cloudflare:workers';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { KINDS, pushAll } from './push.js';
import { connectUse, machineMay, machinesOf, siblingOf, ownLogin, ownRoute } from './own.js';
import { appOf, b64, body, DAY, Fail, fail, finish, grant, json, MIN, secret, sha, sixDigits, unb64 } from './util.js';

const LOGIN_FOR = 15 * MIN;
const MAX_TRIES = 5; // guesses at one emailed code
const EMAILS_PER_ADDRESS = 5; // per 15 minutes
const EMAILS_PER_DAY = 300; // everyone together: a ceiling on cost and abuse
const BLOBS = { settings: 1e6, files: 25e6, usage: 5e6, board: 10e6, machines: 100e3 }; // name -> most bytes
const CHATS = { chat: 40e6, move: 50e6 }; // the same for chat-<id> (a chat's transcript) and move-<id> (a project's unsaved work, on its way to another computer)
const KEEP = { chat: 30 * DAY, move: DAY }; // after the last upload
const CHATS_MAX = 2e9; // all of one account's together
const chatBlob = (name) => name.match(/^(chat|move)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)?.[1];
const mostBytes = (name, env) => (Object.hasOwn(BLOBS, name) ? BLOBS[name] : env.OWN && chatBlob(name) === 'move' ? 200e6 /* the first time a machine gets the whole project */ : CHATS[chatBlob(name)]);
const AVATAR_MAX = 300e3;
const SITE = 'https://buildwithupdraft.com';
const HIDDEN = ['api.buildwithupdraft.com', 'updraft-api.jettstauver.com']; // for apps only
const siteOf = (url) => (HIDDEN.includes(url.hostname) ? SITE : url.origin);
const WEB_FOR = 30 * DAY; // a browser that isn't used this long is signed out
const cookie = (token, age = 400 * 86400) => ({ 'set-cookie': `__Host-updraft=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}` });

/* ---- sign-in, in the browser ---- */

async function emailLogin(req, env, url) {
  const b = await body(req), app = appOf(b), now = Date.now();
  const email = String(b.email ?? '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/.test(email)) fail(400, 'That email address doesn’t look right.');
  const sent = await env.DB.prepare('SELECT COUNT(*) AS day, COALESCE(SUM(email = ?1 AND created > ?2), 0) AS mine FROM logins WHERE email IS NOT NULL AND created > ?3')
    .bind(email, now - 15 * MIN, now - DAY).first();
  if (sent.mine >= EMAILS_PER_ADDRESS) fail(429, 'Too many emails to this address. Try again in 15 minutes.');
  if (sent.day >= EMAILS_PER_DAY) fail(429, 'Updraft has sent too many emails today. Try again tomorrow, or use a passkey.');
  const id = secret(), link = secret(), code = sixDigits();
  await env.DB.prepare('INSERT INTO logins (id, email, code_hash, link_hash, app, created, expires) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, email, await sha(id + code), await sha(link), JSON.stringify(app), now, now + LOGIN_FOR).run();
  const to = `${url.origin}/login/link${app.web ? '?web=1' : ''}#${link}`; // after the #, so it never shows up in a server log
  if (app.phone) { // a link opened in Mail can't get back to the app's sign-in sheet
    await env.EMAIL.send({ from: { email: env.MAIL_FROM, name: 'Updraft' }, to: email, subject: `${code} is your Updraft code`,
      text: `Type this code in Updraft on your phone: ${code}\n\nIt works for 15 minutes. If you didn't ask for this, ignore it and don't share the code.`,
      html: `<div style="font:16px/1.5 system-ui,sans-serif;max-width:440px"><p>Type this code in Updraft on your phone:</p><p style="font:600 28px ui-monospace,monospace;letter-spacing:.15em;margin:0">${code}</p><p style="color:#777;font-size:14px">It works for 15 minutes. If you didn’t ask for this, ignore it and don’t share the code.</p></div>` });
    return json({ id });
  }
  const place = app.web ? 'in the browser' : 'on the computer';
  await env.EMAIL.send({
    from: { email: env.MAIL_FROM, name: 'Updraft' }, to: email, subject: `${code} is your Updraft code`,
    text: `Sign in to Updraft ${place} you started ${app.web ? 'in' : 'on'}:\n${to}\n\nOr type this code there: ${code}\n\nBoth work for 15 minutes. If you didn't ask for this, ignore it and don't share the code.`,
    html: `<div style="font:16px/1.5 system-ui,sans-serif;max-width:440px"><p>Sign in to Updraft ${place} you started ${app.web ? 'in' : 'on'}:</p><p><a href="${to}" style="display:inline-block;background:#ba2b2b;color:#fff;font-weight:600;padding:10px 18px;border-radius:8px;text-decoration:none">Sign in to Updraft</a></p><p>Or type this code there:</p><p style="font:600 28px ui-monospace,monospace;letter-spacing:.15em;margin:0">${code}</p><p style="color:#777;font-size:14px">Both work for 15 minutes. If you didn’t ask for this, ignore it and don’t share the code.</p></div>`,
  });
  return json({ id });
}

async function checkCode(req, env) {
  const { id, code } = await body(req);
  const row = await env.DB.prepare('UPDATE logins SET tries = tries + 1 WHERE id = ? AND email IS NOT NULL AND tries < ? AND expires > ? RETURNING code_hash')
    .bind(String(id), MAX_TRIES, Date.now()).first();
  if (!row) fail(400, 'This code no longer works. Ask for a new email.');
  if (row.code_hash !== await sha(String(id) + String(code ?? '').replace(/\D/g, ''))) fail(400, 'That code isn’t right.');
  return finishEmail(env, 'id', String(id));
}
const checkLink = async (req, env) => finishEmail(env, 'link_hash', await sha(String((await body(req)).token)));

/** Uses up the attempt, then signs in its address, creating the account the first time. */
async function finishEmail(env, column, value) {
  const now = Date.now();
  // The row stays, emptied, so it still counts towards the email limits.
  const row = await env.DB.prepare(`SELECT id, email, app FROM logins WHERE ${column} = ? AND email IS NOT NULL AND expires > ?`).bind(value, now).first();
  const used = row && await env.DB.prepare('UPDATE logins SET expires = 0, link_hash = NULL WHERE id = ? AND expires > ?').bind(row.id, now).run();
  if (!used?.meta.changes) fail(400, 'This link was already used or is too old. Start again from Updraft.');
  const id = await userFor(env, row.email);
  return json({ ...await finish(env, id, JSON.parse(row.app)), enroll: await grant(env, 'enroll', id) });
}
/** The account with this proven address, made the first time. */
async function userFor(env, email) {
  await env.DB.prepare('INSERT INTO users (id, email, created) VALUES (?, ?, ?) ON CONFLICT (email) DO NOTHING').bind(crypto.randomUUID(), email, Date.now()).run();
  return (await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first()).id;
}

// Google sends the browser back with a signed statement of who signed in (an ID token), so no client secret is needed.
// Google only returns to addresses listed for our client. That is still the API's, which only passes the browser on.
// ponytail: once https://buildwithupdraft.com/login/google-return is listed in the Google Cloud console, this can be `${url.origin}/login/google-return`.
const googleReturn = (url) => `${url.origin === SITE ? 'https://api.buildwithupdraft.com' : url.origin}/login/google-return`;
async function googleStart(req, env, url) {
  const app = appOf(await body(req)), now = Date.now(), id = secret(), nonce = `google.${secret()}`; // the prefix keeps it apart from passkey attempts
  await env.DB.prepare('INSERT INTO logins (id, app, webauthn, created, expires) VALUES (?, ?, ?, ?, ?)').bind(id, JSON.stringify(app), nonce, now, now + LOGIN_FOR).run();
  return json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ client_id: env.GOOGLE_CLIENT, redirect_uri: googleReturn(url), response_type: 'id_token', response_mode: 'form_post', scope: 'openid email', prompt: 'select_account', state: id, nonce })}` });
}
/** Google's answer, posted by the browser. Ends in the app, or back on the sign-in page. */
async function googleReturned(req, env) {
  const form = await req.formData().catch(() => fail(400, 'Bad request'));
  const login = await env.DB.prepare("DELETE FROM logins WHERE id = ? AND webauthn LIKE 'google.%' AND expires > ? RETURNING app, webauthn").bind(String(form.get('state')), Date.now()).first();
  const go = (to) => new Response(null, { status: 303, headers: { location: to, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  if (!login) return go('/login?error=google');
  const app = JSON.parse(login.app), who = await googleUser(env, String(form.get('id_token') ?? ''), login.webauthn);
  if (!who) return go(`/login?${new URLSearchParams({ ...app, ...(form.get('error') !== 'access_denied' && { error: 'google' }) })}`); // access_denied: they cancelled
  return go((await finish(env, await userFor(env, who), app)).redirect);
}
/** The verified email address in a Google ID token, or null if anything about it is off. */
async function googleUser(env, token, nonce) {
  try {
    const [head, claims, sig] = token.split('.'), read = (part) => JSON.parse(new TextDecoder().decode(unb64(part)));
    const { kid, alg } = read(head);
    if (alg !== 'RS256') return null;
    const { keys } = await (await fetch(env.GOOGLE_CERTS, { cf: { cacheTtl: 3600, cacheEverything: true } })).json();
    const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, jwk = keys.find((k) => k.kid === kid);
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, rsa, false, ['verify']);
    if (!await crypto.subtle.verify(rsa, key, unb64(sig), new TextEncoder().encode(`${head}.${claims}`))) return null;
    const c = read(claims);
    const ok = c.iss === 'https://accounts.google.com' && c.aud === env.GOOGLE_CLIENT && c.nonce === nonce && c.exp * 1000 > Date.now() && c.email_verified === true;
    return ok ? String(c.email).toLowerCase() : null;
  } catch { return null; }
}

async function passkeyOptions(req, env, url) {
  const app = appOf(await body(req)), now = Date.now(), id = secret();
  const options = await generateAuthenticationOptions({ rpID: url.hostname, userVerification: 'required' });
  await env.DB.prepare('INSERT INTO logins (id, app, webauthn, created, expires) VALUES (?, ?, ?, ?, ?)').bind(id, JSON.stringify(app), options.challenge, now, now + LOGIN_FOR).run();
  return json({ id, options });
}
async function passkeyLogin(req, env, url) {
  const { id, response } = await body(req);
  const login = await env.DB.prepare('DELETE FROM logins WHERE id = ? AND webauthn IS NOT NULL AND expires > ? RETURNING app, webauthn').bind(String(id), Date.now()).first();
  if (!login) fail(400, 'That took too long. Try again.');
  const key = await env.DB.prepare('SELECT * FROM passkeys WHERE id = ?').bind(String(response?.id)).first();
  if (!key) fail(400, 'Updraft doesn’t know this passkey. Sign in by email instead.');
  const result = await verifyAuthenticationResponse({
    response, expectedChallenge: login.webauthn, expectedOrigin: url.origin, expectedRPID: url.hostname, requireUserVerification: true,
    credential: { id: key.id, publicKey: unb64(key.public_key), counter: key.counter, transports: JSON.parse(key.transports) },
  }).catch(() => null);
  if (!result?.verified) fail(400, 'That passkey didn’t work. Try again, or sign in by email.');
  await env.DB.prepare('UPDATE passkeys SET counter = ? WHERE id = ?').bind(result.authenticationInfo.newCounter, key.id).run();
  return json(await finish(env, key.user_id, JSON.parse(login.app)));
}

async function enrollOptions(req, env, url) {
  const hash = await sha(String((await body(req)).enroll));
  const user = await env.DB.prepare("SELECT u.id, u.email FROM grants g JOIN users u ON u.id = g.user_id WHERE g.hash = ? AND g.kind = 'enroll' AND g.expires > ?").bind(hash, Date.now()).first();
  if (!user) fail(400, 'That took too long. Add the passkey from Updraft, under Account and sync.');
  const have = await env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').bind(user.id).all();
  const options = await generateRegistrationOptions({
    rpName: 'Updraft', rpID: url.hostname, userName: user.email, userID: new TextEncoder().encode(user.id),
    excludeCredentials: have.results.map((k) => ({ id: k.id, transports: JSON.parse(k.transports) })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  await env.DB.prepare('UPDATE grants SET challenge = ? WHERE hash = ?').bind(options.challenge, hash).run();
  return json({ options });
}
async function enroll(req, env, url) {
  const b = await body(req);
  const g = await env.DB.prepare("DELETE FROM grants WHERE hash = ? AND kind = 'enroll' AND challenge IS NOT NULL AND expires > ? RETURNING user_id, challenge").bind(await sha(String(b.enroll)), Date.now()).first();
  if (!g) fail(400, 'That took too long. Add the passkey from Updraft, under Account and sync.');
  const result = await verifyRegistrationResponse({ response: b.response, expectedChallenge: g.challenge, expectedOrigin: url.origin, expectedRPID: url.hostname, requireUserVerification: true }).catch(() => null);
  if (!result?.verified) fail(400, 'The passkey wasn’t saved. Add it from Updraft, under Account and sync.');
  const c = result.registrationInfo.credential;
  await env.DB.prepare('INSERT INTO passkeys (id, user_id, public_key, counter, transports, created) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(c.id, g.user_id, b64(c.publicKey), c.counter, JSON.stringify(c.transports ?? []), Date.now()).run();
  return json({});
}

/* ---- simple sync: the account key kept here, so signing in is enough ---- */

const unhex = (s) => Uint8Array.from(s.match(/../g), (x) => parseInt(x, 16));
const hex = (bytes) => Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
async function vault(env) {
  if (!env.KEY_SECRET) fail(503, 'Updraft’s server can’t set up sync right now. Try again later.');
  return crypto.subtle.importKey('raw', unb64(env.KEY_SECRET), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const boundTo = (userId) => new TextEncoder().encode(`updraft key copy/${userId}`); // so one account's copy can't be passed off as another's
async function lockKey(env, userId, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: boundTo(userId) }, await vault(env), unhex(key));
  return b64(new Uint8Array([...iv, ...new Uint8Array(data)]));
}
async function unlockKey(env, me) {
  const all = unb64(me.key_copy);
  return hex(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12), additionalData: boundTo(me.id) }, await vault(env), all.slice(12))));
}
/** The fingerprint is no secret, so a key only counts if it really has that fingerprint (the same one as in cloud.rs). */
async function isKey(key, check) {
  if (!/^[0-9a-f]{64}$/.test(key)) return false;
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...new TextEncoder().encode('updraft account key'), ...unhex(key)])))) === check;
}

/* ---- the app ---- */

async function newDevice(b, env, platform) {
  const now = Date.now();
  const g = await env.DB.prepare("DELETE FROM grants WHERE hash = ? AND kind = 'code' AND expires > ? RETURNING user_id, challenge").bind(await sha(String(b.code)), now).first();
  if (!g || g.challenge !== await sha(String(b.verifier))) fail(400, 'The sign-in expired. Try again.');
  const t = secret(), id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO devices (id, user_id, token_hash, platform, created, seen) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, g.user_id, await sha(t), platform, now, now).run();
  return t;
}
const token = async (req, env) => { const b = await body(req); return json({ token: await newDevice(b, env, ['Windows', 'iPhone'].includes(b.platform) ? b.platform : 'Mac') }); };
/** The same for a browser, on our website. */
const webSession = async (req, env) => json({}, 200, cookie(await newDevice(await body(req), env, 'Web')));
async function webOut(req, env) {
  const me = await signedIn(req, env).catch(() => null);
  if (me?.platform === 'Web') {
    await env.DB.prepare('DELETE FROM devices WHERE id = ?').bind(me.device).run();
    await env.LINK.getByName(me.id).kick(me.device);
  }
  return json({}, 200, cookie('', 0));
}

async function signedIn(req, env) {
  // The cookie never comes along from other websites (SameSite), and anything that changes something also has to say it's from ours.
  const ours = req.method === 'GET' || req.headers.get('origin') === new URL(req.url).origin;
  const bearer = req.headers.get('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1], t = bearer ?? (ours && req.headers.get('cookie')?.match(/(?:^|; )__Host-updraft=([\w-]{43})(?:;|$)/)?.[1]);
  const me = t && await env.DB.prepare('SELECT u.*, d.id AS device, d.platform, d.seen FROM devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash = ?').bind(await sha(t)).first();
  if (!me || (me.platform === 'Web') === !!bearer || (me.platform === 'Web' && Date.now() - me.seen > WEB_FOR)) fail(401, 'This computer is signed out of Updraft.');
  if (Date.now() - me.seen > 60 * MIN) await env.DB.prepare('UPDATE devices SET seen = ? WHERE id = ?').bind(Date.now(), me.device).run(); // at most hourly: writes are what D1 limits
  return me;
}

async function account(env, me) {
  const [devices, passkeys] = await env.DB.batch([
    env.DB.prepare('SELECT id, platform, created, seen FROM devices WHERE user_id = ? ORDER BY seen DESC').bind(me.id),
    env.DB.prepare('SELECT id, transports, created FROM passkeys WHERE user_id = ? ORDER BY created').bind(me.id),
  ]);
  // approved: apps up to 26.1.48 wait for it; signing in has been enough since
  return json({ id: me.id, email: me.email, name: me.name, avatar: me.avatar, keyCheck: me.key_check, simple: !!me.key_copy, publisher: !!me.publisher, device: me.device, devices: devices.results.map((d) => ({ ...d, approved: true })), passkeys: passkeys.results.map((k) => ({ ...k, transports: JSON.parse(k.transports) })) });
}

const imageType = (b) => (b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 ? 'image/png' : null);
async function putAvatar(req, env, me) {
  if (!(Number(req.headers.get('content-length')) <= AVATAR_MAX)) fail(413, 'That picture is too big.');
  const bytes = new Uint8Array(await req.arrayBuffer()), contentType = imageType(bytes);
  if (!contentType || bytes.length > AVATAR_MAX) fail(400, 'Choose a PNG or JPEG picture.');
  const key = `u/${me.id}/avatar-${crypto.randomUUID()}`;
  await env.FILES.put(key, bytes, { httpMetadata: { contentType } });
  await env.DB.prepare('UPDATE users SET avatar = ? WHERE id = ?').bind(key, me.id).run();
  if (me.avatar) await env.FILES.delete(me.avatar);
  return json({ avatar: key });
}

async function getBlob(url, env, me, name) {
  const row = await env.DB.prepare('SELECT version, r2_key FROM blobs WHERE user_id = ? AND name = ?').bind(me.id, name).first();
  const headers = { 'x-version': String(row?.version ?? 0), 'cache-control': 'no-store' };
  if (!row || String(row.version) === url.searchParams.get('have')) return new Response(null, { status: 204, headers });
  const file = await env.FILES.get(row.r2_key);
  if (!file) fail(409, 'This was just replaced. Try again.');
  return new Response(file.body, { headers: { ...headers, 'content-type': 'application/octet-stream' } });
}
/** Accepts an upload only if it builds on the newest version, so two computers can't overwrite each other. */
async function putBlob(req, env, me, name) {
  const size = Number(req.headers.get('content-length')), base = Number(req.headers.get('if-match'));
  if (!req.headers.get('if-match') || !Number.isInteger(base) || base < 0 || !size) fail(400, 'Bad request');
  if (!me.key_check) fail(409, 'Sync was reset on another computer.');
  if (size > mostBytes(name, env)) fail(413, 'This is more than Updraft can sync.');
  if (chatBlob(name)) {
    const { total } = await env.DB.prepare('SELECT COALESCE(SUM(size), 0) AS total FROM blobs WHERE user_id = ? AND name != ?').bind(me.id, name).first();
    if (total + size > CHATS_MAX) fail(413, 'Your synced chats take up all the room there is. Older ones are removed after 30 days.');
  }
  const old = await env.DB.prepare('SELECT version, r2_key FROM blobs WHERE user_id = ? AND name = ?').bind(me.id, name).first();
  if ((old?.version ?? 0) !== base) fail(409, 'Another computer synced first.');
  const key = `u/${me.id}/${name}-${crypto.randomUUID()}`, now = Date.now();
  await env.FILES.put(key, req.body.pipeThrough(new FixedLengthStream(size)));
  const done = await (old
    ? env.DB.prepare('UPDATE blobs SET version = version + 1, r2_key = ?, size = ?, updated = ? WHERE user_id = ? AND name = ? AND version = ?').bind(key, size, now, me.id, name, base)
    : env.DB.prepare('INSERT INTO blobs (r2_key, size, updated, user_id, name, version) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT DO NOTHING').bind(key, size, now, me.id, name)).run();
  if (!done.meta.changes) { await env.FILES.delete(key); fail(409, 'Another computer synced first.'); }
  if (old) await env.FILES.delete(old.r2_key);
  return json({ version: base + 1 });
}

/* ---- new versions of Updraft ---- */

// In FILES, for each kind of computer: app/<target>/latest.json, and app/<target>/<version>/ with "full" and "from-<older version>",
// which holds only what changed since that one. The app puts them together and checks the result; we only hand them out.
const TARGETS = ['win-x64', 'mac-arm64', 'mac-x64'];
const VERSION = /^\d{1,4}(\.\d{1,6}){1,3}$/;
const KEEP_VERSIONS = 5;
const UPDATE_MAX = 60e6;
const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};
const latestOf = async (env, target) => (await env.FILES.get(`app/${target}/latest.json`))?.json() ?? null;
const isUpdateFile = (version, file) => VERSION.test(version ?? '') && (file === 'full' || (file?.startsWith('from-') && VERSION.test(file.slice(5))));

/** Anyone may look and download, signed in or not. have: the version this computer still has the files of. */
async function getUpdate(env, url, [target, version, file]) {
  if (!TARGETS.includes(target)) fail(404, 'Not found');
  if (!version) {
    const now = await latestOf(env, target);
    if (!now) return json({});
    const { files, ...rest } = now, patch = `from-${url.searchParams.get('have')}`, get = Object.hasOwn(files, patch) ? patch : 'full';
    return json({ ...rest, get, bytes: files[get] });
  }
  const found = isUpdateFile(version, file) && await env.FILES.get(`app/${target}/${version}/${file}`);
  return found ? new Response(found.body, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } }) : fail(404, 'Not found');
}
/** Files first, then the POST that makes them the newest version: until then nobody gets to see them. */
async function publishUpdate(req, env, me, [target, version, file]) {
  if (!me.publisher) fail(403, 'This account can’t publish new versions of Updraft.');
  if (!TARGETS.includes(target)) fail(404, 'Not found');
  const b = version ? null : await body(req), v = version ?? String(b.version), now = await latestOf(env, target);
  if (!VERSION.test(v)) fail(400, 'Bad request');
  if (now && !newer(v, now.version)) fail(409, `v${now.version} is already out. Give this one a higher version.`);
  if (req.method === 'PUT') {
    const size = Number(req.headers.get('content-length'));
    if (!isUpdateFile(v, file) || !size) fail(400, 'Bad request');
    if (size > UPDATE_MAX) fail(413, 'This update is too big.');
    await env.FILES.put(`app/${target}/${v}/${file}`, req.body);
    return json({});
  }
  // sig: the publisher's signature, which the app checks with a key of its own, so this server alone can't hand out a file
  if (!/^[0-9a-f]{64}$/.test(b.sha256) || !Number.isInteger(b.size) || !/^[A-Za-z0-9+/]{86}==$/.test(b.sig ?? '')) fail(400, 'Bad request');
  const prefix = `app/${target}/${v}/`, files = Object.fromEntries((await env.FILES.list({ prefix })).objects.map((o) => [o.key.slice(prefix.length), o.size]));
  if (!files.full) fail(400, 'Upload the files first.');
  const all = [{ version: v, sha256: b.sha256 }, ...(now?.versions ?? [])];
  await env.FILES.put(`app/${target}/latest.json`, JSON.stringify({ version: v, sha256: b.sha256, sig: b.sig, size: b.size, files, versions: all.slice(0, KEEP_VERSIONS) }));
  for (const old of all.slice(KEEP_VERSIONS)) await wipeFiles(env, `app/${target}/${old.version}/`);
  return json({});
}

/* ---- anonymous usage ---- */

const COUNTS = ['sessions', 'turns', 'input', 'output', 'cacheRead', 'cacheWrite'];
const EFFORTS = ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const MODEL = /^(other|claude-[\d-]{0,12}(haiku|sonnet|opus|fable)[\d-]{0,16})$/; // the same names as src/lib/telemetry.js
/** One computer's day, from someone who said yes. Added to the totals and then gone: nothing here says who sent it, and it must stay that way. */
async function addTelemetry(req, env) {
  if (!(Number(req.headers.get('content-length')) <= 20e3)) fail(413, 'Too big');
  const { day, platform, version, mode, first, rows } = await body(req), ago = Date.now() - Date.parse(day);
  const ok = /^\d{4}-\d\d-\d\d$/.test(day) && ago > 0 && ago < 16 * DAY && ['Mac', 'Windows'].includes(platform) && VERSION.test(version) && ['simple', 'dev'].includes(mode) && typeof first === 'boolean'
    && Array.isArray(rows) && rows.length > 0 && rows.length <= 50
    && rows.every((r) => r?.harness === 'claude' && MODEL.test(r.model) && EFFORTS.includes(r.effort) && COUNTS.every((c) => Number.isSafeInteger(r[c]) && r[c] >= 0 && r[c] <= 1e11));
  if (!ok) fail(400, 'Bad request');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO telemetry_days VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT DO UPDATE SET computers = computers + 1, first_of_month = first_of_month + excluded.first_of_month').bind(day, platform, version, mode, Number(first)),
    ...rows.map((r) => env.DB.prepare(`INSERT INTO telemetry_use VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET sessions = sessions + excluded.sessions, turns = turns + excluded.turns,
      input = input + excluded.input, output = output + excluded.output, cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`).bind(day, r.harness, r.model, r.effort, ...COUNTS.map((c) => r[c]))),
  ]);
  return json({});
}

/* ---- the open API (website/public/api.html): what someone lets a key read over the internet ---- */

const SHARES = ['limits', 'chats', 'usage'];
/** From a computer: all its online keys, each with only what it may read. Replaces what it sent before, so a removed key is gone. */
async function putOpen(req, env, me) {
  if (!(Number(req.headers.get('content-length')) <= 500e3)) fail(413, 'Too big');
  const { keys } = await body(req), isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (!Array.isArray(keys) || keys.length > 20 || !keys.every((k) => /^[\w-]{43}$/.test(k?.hash) && isObject(k.data) && Object.keys(k.data).every((s) => s === 'utc_offset' || SHARES.includes(s)))) fail(400, 'Bad request');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM open_keys WHERE device_id = ? AND hash NOT IN (SELECT value FROM json_each(?))').bind(me.device, JSON.stringify(keys.map((k) => k.hash))),
    ...keys.map((k) => env.DB.prepare('INSERT INTO open_keys (hash, device_id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET data = excluded.data, updated = excluded.updated WHERE device_id = excluded.device_id')
      .bind(k.hash, me.device, JSON.stringify(k.data), Date.now())),
  ]);
  return json({});
}
/** The same answers as src-tauri/src/api.rs, plus when the computer last sent them. */
async function readOpen(req, env, what) {
  const key = req.headers.get('authorization')?.match(/^Bearer +(upd_[\w-]{43})$/i)?.[1];
  const row = key && await env.DB.prepare('SELECT data, updated FROM open_keys WHERE hash = ?').bind(await sha(key)).first();
  if (!row) fail(401, "Send a key from Updraft's settings that is allowed online: Authorization: Bearer <key>");
  const { utc_offset = null, ...data } = JSON.parse(row.data);
  if (what !== 'status' && !Object.hasOwn(data, what)) fail(403, "This key can't read that");
  return json({ api: 1, now: Math.floor(Date.now() / 1000), utc_offset, updated: Math.floor(row.updated / 1000), ...(what === 'status' ? data : { [what]: data[what] }) });
}

async function dropBlob(env, row) {
  const gone = await env.DB.prepare('DELETE FROM blobs WHERE user_id = ? AND name = ? AND version = ?').bind(row.user_id, row.name, row.version).run();
  if (gone.meta.changes) await env.FILES.delete(row.r2_key); // not if it was just replaced
}

async function wipeFiles(env, prefix, keep) {
  let cursor;
  do {
    const list = await env.FILES.list({ prefix, cursor });
    const keys = list.objects.map((o) => o.key).filter((k) => k !== keep);
    if (keys.length) await env.FILES.delete(keys);
    cursor = list.truncated ? list.cursor : null;
  } while (cursor);
}

/** Files first: if that fails halfway, the account is still there to try again. */
async function deleteAccount(env, user) {
  if (env.MACHINES && !user.machine) { await env.MACHINES.dropAll(user.id); for (const m of await machinesOf(env, user.id)) await deleteAccount(env, m); }
  await wipeFiles(env, `u/${user.id}/`);
  await env.LINK.getByName(user.id).kick();
  await env.LINK.getByName(user.id).forget();
  await env.DB.batch([env.DB.prepare('DELETE FROM logins WHERE email = ?').bind(user.email), env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id)]);
}

async function route(req, env, url) {
  const at = `${req.method} ${url.pathname}`;
  if (HIDDEN.includes(url.hostname) && !url.pathname.startsWith('/v1/') && at !== 'POST /login/google-return') // older apps still open /login here
    return new Response(null, { status: 302, headers: { location: SITE + (/^\/(login(\/\w+)?|privacy)$/.test(url.pathname) ? url.pathname + url.search : '/') } });
  if (url.pathname.startsWith('/login/') || at === 'POST /v1/token') {
    if (!(await env.LIMIT.limit({ key: req.headers.get('cf-connecting-ip') ?? 'local' })).success) fail(429, 'Too many tries. Wait a minute.');
    if (at === 'POST /v1/token') return token(req, env);
    if (at === 'POST /login/google-return') return googleReturned(req, env); // comes from Google's page, so not our origin
    if (req.headers.get('origin') !== url.origin) fail(403, 'Open this page from Updraft.');
    const step = { ...(env.EMAIL && { 'POST /login/email': emailLogin, 'POST /login/code': checkCode, 'POST /login/confirm': checkLink }), 'POST /login/passkey-options': passkeyOptions,
      'POST /login/passkey': passkeyLogin, ...(env.GOOGLE_CLIENT && { 'POST /login/google': googleStart }), 'POST /login/enroll-options': enrollOptions, 'POST /login/enroll': enroll,
      'POST /login/session': webSession, 'POST /login/out': webOut, ...(env.OWN && ownLogin(signedIn)) }[at];
    return step ? step(req, env, url) : fail(404, 'Not found');
  }
  if (!url.pathname.startsWith('/v1/')) fail(404, 'Not found');

  if (at === 'GET /v1/live') {
    if (req.headers.get('upgrade') !== 'websocket') fail(426, 'Bad request');
    const g = await env.DB.prepare("DELETE FROM grants WHERE hash = ? AND kind = 'live' AND expires > ? RETURNING user_id, challenge").bind(await sha(url.searchParams.get('ticket') ?? ''), Date.now()).first();
    const device = g && await env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').bind(g.challenge, g.user_id).first();
    if (!device) fail(401, 'This computer is signed out of Updraft.');
    return env.LINK.getByName(g.user_id).fetch(new Request(url.origin, { headers: { upgrade: 'websocket', 'x-device': device.id } }));
  }

  // Versions of the apps and anonymous counts are only for Updraft's cloud: on someone's own server nobody gets to write without signing in.
  if (env.OWN && /^\/v1\/(updates|telemetry)(\/|$)/.test(url.pathname)) fail(404, 'Not found');

  const update = url.pathname.startsWith('/v1/updates/') && url.pathname.split('/').slice(3);
  if (update && req.method === 'GET') {
    if (!(await env.LIMIT.limit({ key: `updates ${req.headers.get('cf-connecting-ip') ?? 'local'}` })).success) fail(429, 'Too many tries. Wait a minute.');
    return getUpdate(env, url, update);
  }

  if (at === 'POST /v1/telemetry') {
    if (!(await env.LIMIT.limit({ key: `telemetry ${req.headers.get('cf-connecting-ip') ?? 'local'}` })).success) fail(429, 'Too many tries. Wait a minute.');
    return addTelemetry(req, env);
  }

  const open = req.method === 'GET' && url.pathname.match(/^\/v1\/(status|limits|chats|usage)$/)?.[1];
  if (open) {
    if (!(await env.LIMIT.limit({ key: `open ${req.headers.get('cf-connecting-ip') ?? 'local'}` })).success) fail(429, 'Too many tries. Wait a minute.');
    return readOpen(req, env, open);
  }

  if (env.OWN && at === 'POST /v1/connect') {
    if (!(await env.LIMIT.limit({ key: req.headers.get('cf-connecting-ip') ?? 'local' })).success) fail(429, 'Too many tries. Wait a minute.');
    return connectUse(req, env);
  }

  const me = await signedIn(req, env);
  if (update && (update.length === 3 ? req.method === 'PUT' : update.length === 1 && req.method === 'POST')) return publishUpdate(req, env, me, update);
  const [, , what, id] = url.pathname.split('/');
  if (env.OWN) await machineMay(env, me, at);
  if (env.OWN && at === 'POST /v1/sibling') return siblingOf(req, env, me);
  if (env.OWN) { const r = await ownRoute(req, env, url, me, deleteAccount); if (r) return r; }
  if (at === 'GET /v1/me') return account(env, me);
  if (at === 'PATCH /v1/me') {
    await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(String((await body(req)).name ?? '').trim().slice(0, 80), me.id).run();
    return json({});
  }
  if (at === 'DELETE /v1/me') {
    await deleteAccount(env, me);
    return json({});
  }
  if (at === 'GET /v1/avatar') {
    const file = me.avatar && await env.FILES.get(me.avatar);
    return file ? new Response(file.body, { headers: { 'content-type': file.httpMetadata.contentType, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } }) : fail(404, 'No picture');
  }
  if (at === 'PUT /v1/avatar') return putAvatar(req, env, me);
  if (at === 'DELETE /v1/avatar') {
    await env.DB.prepare('UPDATE users SET avatar = NULL WHERE id = ?').bind(me.id).run();
    if (me.avatar) await env.FILES.delete(me.avatar);
    return json({});
  }
  if (at === 'GET /v1/key') return json({ key: me.key_copy ? await unlockKey(env, me) : null });
  // POST: the first computer sets it; after that it only changes through a reset. With key: simple sync. Without: Enhanced Protection.
  // PUT: from Enhanced Protection to simple sync, by a computer that has the key.
  if (at === 'POST /v1/key' || at === 'PUT /v1/key') {
    const { check, key } = await body(req), first = req.method === 'POST';
    if (!/^[0-9a-f]{64}$/.test(check) || (key === undefined ? !first : !await isKey(key, check))) fail(400, 'Bad request');
    const copy = key === undefined ? null : await lockKey(env, me.id, key);
    const r = await (first
      ? env.DB.prepare('UPDATE users SET key_check = ?, key_copy = ? WHERE id = ? AND key_check IS NULL').bind(check, copy, me.id)
      : env.DB.prepare('UPDATE users SET key_copy = ? WHERE id = ? AND key_check = ? AND key_copy IS NULL').bind(copy, me.id, check)).run();
    if (!r.meta.changes) fail(409, first ? 'Sync is already set up on another computer.' : 'Sync was changed on another computer. Try again.');
    return json({});
  }
  if (at === 'DELETE /v1/key') { // start over: drop what was synced, and the key with it
    await env.DB.batch([env.DB.prepare('DELETE FROM blobs WHERE user_id = ?').bind(me.id), env.DB.prepare('UPDATE users SET key_check = NULL, key_copy = NULL WHERE id = ?').bind(me.id)]);
    await wipeFiles(env, `u/${me.id}/`, me.avatar);
    return json({});
  }
  // One more passkey: the app opens this page in the browser. After the #, so it never shows up in a server log.
  if (at === 'POST /v1/passkeys') return json({ url: `${siteOf(url)}/login/add#${await grant(env, 'enroll', me.id)}` });
  if (req.method === 'DELETE' && what === 'passkeys' && id) {
    await env.DB.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(id, me.id).run();
    return json({});
  }
  if (req.method === 'DELETE' && what === 'devices' && id) {
    await env.DB.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?').bind(id, me.id).run();
    await env.LINK.getByName(me.id).kick(id);
    return json({});
  }
  if (at === 'PUT /v1/push') { // this phone: where Apple reaches it, and which kinds it wants
    const { token, wants, test } = await body(req);
    if ((token !== null && !/^[0-9a-f]{32,200}$/.test(token)) || !Array.isArray(wants) || !wants.every((k) => Object.hasOwn(KINDS, k))) fail(400, 'Bad request');
    if (token) await env.DB.prepare('UPDATE devices SET push_token = NULL WHERE push_token = ? AND id != ?').bind(token, me.device).run(); // signed in again: the old one is the same phone
    await env.DB.prepare('UPDATE devices SET push_token = ?, push_wants = ?, push_test = ? WHERE id = ?').bind(token, JSON.stringify([...new Set(wants)]), Number(!!test), me.device).run();
    return json({});
  }
  if (at === 'POST /v1/push') { // from a computer, sealed for the phones
    const { kind, chat, sealed } = await body(req);
    if (!['ask', 'claude', 'done'].includes(kind) || !/^[\w-]{0,64}$/.test(chat) || typeof sealed !== 'string' || !/^[\w+/=]{1,3000}$/.test(sealed)) fail(400, 'Bad request');
    if (!(await env.LIMIT.limit({ key: `push ${me.id}` })).success) fail(429, 'Too many notifications. Wait a minute.');
    await pushAll(env, me.id, kind, { from: me.device, chat, sealed });
    return json({});
  }
  if (at === 'PUT /v1/open') return putOpen(req, env, me);
  if (at === 'POST /v1/limits') { // when Claude's limits start over (seconds), so phones hear it even with every computer off
    const b = await body(req);
    await env.LINK.getByName(me.id).resets(me.id, Object.fromEntries(['five_hour', 'seven_day'].filter((k) => Number.isFinite(b[k])).map((k) => [k, b[k] * 1000])));
    return json({});
  }
  if (req.method === 'POST' && what === 'devices' && id) return json({}); // "Allow" in apps up to 26.1.48
  // The live link: a web page can't send our token with a WebSocket, so the app gets a ticket that works once.
  if (at === 'POST /v1/live') return json({ url: `${url.origin.replace(/^http/, 'ws')}/v1/live?ticket=${await grant(env, 'live', me.id, me.device)}` });
  if (req.method === 'DELETE' && what === 'blobs' && chatBlob(id ?? '')) {
    const row = await env.DB.prepare('SELECT user_id, name, version, r2_key FROM blobs WHERE user_id = ? AND name = ?').bind(me.id, id).first();
    if (row) await dropBlob(env, row);
    return json({});
  }
  if (what === 'blobs' && mostBytes(id ?? '', env)) {
    if (req.method === 'GET') return getBlob(url, env, me, id);
    if (req.method === 'PUT') return putBlob(req, env, me, id);
  }
  fail(404, 'Not found');
}

export default {
  async fetch(req, env) {
    try { return await route(req, env, new URL(req.url)); } catch (e) {
      if (e instanceof Fail) return json({ error: e.message }, e.status);
      console.error(e.stack ?? String(e)); // never log request contents
      return json({ error: 'Something went wrong on Updraft’s server.' }, 500);
    }
  },
  async scheduled(_, env) {
    const now = Date.now();
    await env.DB.batch([env.DB.prepare('DELETE FROM logins WHERE created < ?').bind(now - DAY), env.DB.prepare('DELETE FROM grants WHERE expires < ?').bind(now),
      env.DB.prepare('DELETE FROM open_keys WHERE updated < ?').bind(now - 30 * DAY),
      env.DB.prepare("DELETE FROM devices WHERE platform = 'Web' AND seen < ?").bind(now - WEB_FOR)]);
    const old = await env.DB.prepare("SELECT user_id, name, version, r2_key FROM blobs WHERE (name LIKE 'chat-%' AND updated < ?) OR (name LIKE 'move-%' AND updated < ?) LIMIT 300").bind(now - KEEP.chat, now - KEEP.move).all();
    for (const row of old.results) await dropBlob(env, row);
  },
};

const FRAME_MAX = 1e6;
/**
 * One per account: passes messages between the computers that are online, and tells them who is. It keeps no messages. They are
 * encrypted by the computers, so it can't read them. It also remembers when Claude's limits start over, to tell the phones. App to us: { to: device id, or left out for all the others, data }.
 * Us to the app: { from, data } or { online: [device ids] }. "ping" is answered with "pong" without waking this up.
 */
export class Link extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  fetch(req) {
    const device = req.headers.get('x-device'), [client, server] = Object.values(new WebSocketPair());
    const old = this.ctx.getWebSockets(device);
    this.ctx.acceptWebSocket(server, [device]);
    for (const ws of old) ws.close(4000, 'Opened again'); // one link per computer
    this.announce();
    return new Response(null, { status: 101, webSocket: client });
  }
  announce(gone) {
    const open = this.ctx.getWebSockets().filter((ws) => ws !== gone && ws.readyState === WebSocket.OPEN);
    const text = JSON.stringify({ online: [...new Set(open.map((ws) => this.ctx.getTags(ws)[0]))] });
    for (const ws of open) ws.send(text);
  }
  webSocketMessage(ws, text) {
    if (typeof text !== 'string' || text.length > FRAME_MAX) return ws.close(1009, 'Too big');
    let m; try { m = JSON.parse(text); } catch { return; }
    if (typeof m?.data !== 'string') return;
    const [from] = this.ctx.getTags(ws), out = JSON.stringify({ from, data: m.data });
    for (const other of typeof m.to === 'string' ? this.ctx.getWebSockets(m.to) : this.ctx.getWebSockets()) if (other !== ws && other.readyState === WebSocket.OPEN) other.send(out);
  }
  /** at: { five_hour, seven_day } in ms. Only what is still to come, so an old number can't announce the same reset twice. */
  async resets(user, at) {
    const now = Date.now(), next = { ...(await this.ctx.storage.get('resets'))?.at };
    for (const [k, t] of Object.entries(at)) if (t > now && t < now + 8 * DAY) next[k] = t;
    if (!Object.keys(next).length) return;
    await this.ctx.storage.put('resets', { user, at: next });
    await this.ctx.storage.setAlarm(Math.min(...Object.values(next)));
  }
  async alarm() {
    const { user, at } = (await this.ctx.storage.get('resets')) ?? { at: {} }, now = Date.now();
    const due = Object.keys(at).filter((k) => at[k] <= now), rest = Object.fromEntries(Object.entries(at).filter(([k]) => !due.includes(k)));
    await this.ctx.storage.put('resets', { user, at: rest }); // first: an error further on must not send it again and again
    if (Object.keys(rest).length) await this.ctx.storage.setAlarm(Math.min(...Object.values(rest)));
    for (const k of due) if (now - at[k] < 3600e3) await pushAll(this.env, user, 'reset', { body: `Your ${k === 'five_hour' ? '5-hour' : 'weekly'} limit has started over.` });
  }
  async forget() { await this.ctx.storage.deleteAll(); await this.ctx.storage.deleteAlarm(); }
  webSocketClose(ws) { this.announce(ws); }
  webSocketError(ws) { this.announce(ws); }
  /** Signed out: one computer, or all of them. */
  kick(device) { for (const ws of device ? this.ctx.getWebSockets(device) : this.ctx.getWebSockets()) ws.close(4001, 'Signed out'); }
}
