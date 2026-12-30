// Only on a server someone runs themselves (env.OWN, see server/self-host): signing in without email or Google, the people on that
// server, and their machines.
//
// A sign-in key is 32 random bytes, made in the browser and kept in a password manager. The browser makes an Ed25519 key pair from it,
// and the server only ever gets the public half and signatures. What is signed names this server's address and a one-time challenge, so
// a signature is worth nothing anywhere else or a second time. Nobody can sign up: an account starts with a link from an admin.
import { appOf, body, DAY, fail, finish, grant, json, MIN, secret, sha, unb64 } from './util.js';

const INVITE_FOR = 3 * DAY;
const KEYS_MAX = 10;
const PUBLIC = /^[\w-]{43}$/;

async function signedBy(key, sig, text) {
  try {
    const k = await crypto.subtle.importKey('raw', unb64(key), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', k, unb64(sig), new TextEncoder().encode(text));
  } catch { return false; }
}
/** What the browser signs (website/public/login.js makes the same text). */
const toSign = (what, url, challenge) => `updraft ${what}\n${url.origin}\n${challenge}`;

async function keyOptions(req, env) {
  const app = appOf(await body(req)), now = Date.now(), id = secret(), challenge = secret();
  await env.DB.prepare('INSERT INTO logins (id, app, webauthn, created, expires) VALUES (?, ?, ?, ?, ?)').bind(id, JSON.stringify(app), `key.${challenge}`, now, now + 5 * MIN).run(); // the prefix keeps it apart from passkey attempts
  return json({ id, challenge });
}
async function keyLogin(req, env, url) {
  const { id, key, sig } = await body(req);
  const login = await env.DB.prepare("DELETE FROM logins WHERE id = ? AND webauthn LIKE 'key.%' AND expires > ? RETURNING app, webauthn").bind(String(id), Date.now()).first();
  if (!login) fail(400, 'That took too long. Try again.');
  const row = PUBLIC.test(key) && await signedBy(key, String(sig), toSign('sign-in', url, login.webauthn.slice(4))) && await env.DB.prepare('UPDATE keys SET used = ? WHERE public_key = ? RETURNING user_id').bind(Date.now(), key).first();
  if (!row) fail(400, 'This server doesn’t know that key.');
  return json(await finish(env, row.user_id, JSON.parse(login.app)));
}

const invited = (env, token) => env.DB.prepare("SELECT u.id, u.email FROM grants g JOIN users u ON u.id = g.user_id WHERE g.hash = ? AND g.kind = 'invite' AND g.expires > ?").bind(token, Date.now()).first();
const GONE = 'This link was already used or is too old. Ask for a new one.';
async function inviteLook(req, env) {
  const user = await invited(env, await sha(String((await body(req)).token)));
  return user ? json({ name: user.email }) : fail(400, GONE);
}
/** The first sign-in: the browser made a key, and proves it can sign with it before the link is used up. */
async function inviteUse(req, env, url) {
  const b = await body(req), app = appOf(b), hash = await sha(String(b.token)), user = await invited(env, hash);
  if (!user) fail(400, GONE);
  if (!PUBLIC.test(b.key) || !await signedBy(b.key, String(b.sig), toSign('new key', url, String(b.token)))) fail(400, 'Bad request');
  const used = await env.DB.prepare('DELETE FROM grants WHERE hash = ?').bind(hash).run();
  if (!used.meta.changes) fail(400, GONE);
  await addKey(env, user.id, b.key);
  return json(await finish(env, user.id, app));
}
const addKey = (env, user, key) => env.DB.prepare('INSERT INTO keys (id, user_id, public_key, created) VALUES (?, ?, ?, ?)').bind(crypto.randomUUID(), user, key, Date.now()).run();

/** A link made on a device that is signed in, for one that isn't. */
async function joinUse(req, env) {
  const b = await body(req), app = appOf(b);
  const g = await env.DB.prepare("DELETE FROM grants WHERE hash = ? AND kind = 'join' AND expires > ? RETURNING user_id").bind(await sha(String(b.token)), Date.now()).first();
  return g ? json(await finish(env, g.user_id, app)) : fail(400, GONE);
}

/** Added to the sign-in steps. continue: this browser is signed in already, and someone clicked to let the app in too. */
export const ownLogin = (signedIn) => {
  const known = async (req, env) => { const me = await signedIn(req, env); return me.platform === 'Web' ? me : fail(401, 'Sign in first.'); };
  return {
    'POST /login/key-options': keyOptions, 'POST /login/key': keyLogin, 'POST /login/invite-look': inviteLook, 'POST /login/invite': inviteUse, 'POST /login/join': joinUse,
    'POST /login/who': async (req, env) => { const me = await known(req, env).catch(() => null); return json(me ? { name: me.name || me.email } : {}); },
    'POST /login/continue': async (req, env) => { const app = appOf(await body(req.clone())), me = await known(req, env); return json(await finish(env, me.id, app)); },
  };
};

/* ---- managing the server ---- */

/** Names look like "Anna" or "anna.k": they are shown to people and are unique whatever the capitals. */
const nameOf = (v) => { const n = String(v ?? '').trim(); return /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u.test(n) ? n : fail(400, 'Use 1 to 40 letters, numbers, spaces, dots or dashes.'); };

/** Any older link stops working. */
export async function inviteLink(env, origin, user, keep = INVITE_FOR) {
  await env.DB.prepare("DELETE FROM grants WHERE user_id = ? AND kind = 'invite'").bind(user).run();
  return `${origin}/login/invite#${await grant(env, 'invite', user, null, keep)}`; // after the #, so it never shows up in a server log
}
export async function newPerson(env, name, admin = false) {
  const id = crypto.randomUUID(), n = nameOf(name);
  const r = await env.DB.prepare('INSERT INTO users (id, email, name, created, admin) SELECT ?1, ?2, ?2, ?3, ?4 WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(email) = lower(?2))').bind(id, n, Date.now(), Number(admin)).run();
  return r.meta.changes ? id : fail(409, 'Somebody here already has that name.');
}
/** For a lost or stolen key: nothing that signed in before still works. What they synced stays. */
export async function lockOut(env, user) {
  for (const m of await machinesOf(env, user)) await cutOff(env, m.id); // apps connected to their machines too
  await env.DB.batch(['keys', 'passkeys', 'devices', 'grants'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(user)));
  await env.LINK.getByName(user).kick();
}

/** The requests under /v1/own/. Null: not one of ours. */
export async function ownRoute(req, env, url, me, deleteAccount) {
  const [, , area, what, id, act] = url.pathname.split('/');
  if (area !== 'own') return null;
  if (me.machine) fail(404, 'Not found'); // neither a machine nor an app connected to one manages anything
  const at = `${req.method} ${what ?? ''}${id ? '/:id' : ''}${act ? `/${act}` : ''}`;
  if (at === 'GET ') {
    const keys = await env.DB.prepare('SELECT id, created, used FROM keys WHERE user_id = ? ORDER BY created').bind(me.id).all();
    return json({ name: me.name || me.email, admin: !!me.admin, version: env.VERSION, keys: keys.results, machines: !!env.MACHINES });
  }
  if (at === 'POST name') {
    const n = nameOf((await body(req)).name);
    const r = await env.DB.prepare('UPDATE users SET email = ?1, name = ?1 WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM users WHERE lower(email) = lower(?1) AND id != ?2)').bind(n, me.id).run();
    return r.meta.changes ? json({}) : fail(409, 'Somebody here already has that name.');
  }
  if (at === 'POST link') return json({ url: `${url.origin}/login/join#${await grant(env, 'join', me.id)}` });
  if (at === 'POST keys') { // one more, or a new one after the old one leaked
    const { key, sig } = await body(req);
    if (!PUBLIC.test(key) || !await signedBy(key, String(sig), toSign('new key', url, me.id))) fail(400, 'Bad request');
    const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM keys WHERE user_id = ?').bind(me.id).first();
    if (n >= KEYS_MAX) fail(409, 'You have a lot of keys already. Remove one first.');
    await addKey(env, me.id, key);
    return json({});
  }
  if (at === 'DELETE keys/:id') {
    const r = await env.DB.prepare('DELETE FROM keys WHERE id = ?1 AND user_id = ?2 AND (SELECT COUNT(*) FROM keys WHERE user_id = ?2) > 1').bind(id, me.id).run();
    return r.meta.changes ? json({}) : fail(409, 'This is your only key. Make a new one first.');
  }

  if (what === 'machines') return machines(req, env, me, at, id, deleteAccount);

  if (!me.admin) fail(403, 'Only an admin of this server can do that.');
  if (at === 'GET people') {
    const { results } = await env.DB.prepare(/* people, not machines */ `SELECT id, email AS name, admin, created, (SELECT COUNT(*) FROM keys WHERE user_id = u.id) AS keys, (SELECT COUNT(*) FROM devices WHERE user_id = u.id) AS devices,
      (SELECT MAX(seen) FROM devices WHERE user_id = u.id) AS seen, (SELECT COALESCE(SUM(size), 0) FROM blobs WHERE user_id = u.id) AS bytes FROM users u WHERE machine IS NULL ORDER BY created`).all();
    return json({ people: results.map((p) => ({ ...p, admin: !!p.admin })) });
  }
  if (at === 'POST people') {
    const b = await body(req), who = await newPerson(env, b.name, b.admin === true);
    return json({ id: who, url: await inviteLink(env, url.origin, who) });
  }
  if (at === 'GET status') return json(await env.status());
  const person = what === 'people' && id && await env.DB.prepare('SELECT * FROM users WHERE id = ? AND machine IS NULL').bind(id).first();
  if (what === 'people' && id && !person) fail(404, 'They are no longer on this server.');
  if (person && person.id === me.id) fail(409, 'You can’t do that to yourself.'); // so there is always an admin left
  if (at === 'POST people/:id/link') { await lockOut(env, id); return json({ url: await inviteLink(env, url.origin, id) }); }
  if (at === 'DELETE people/:id') { await deleteAccount(env, person); return json({}); }
  fail(404, 'Not found');
}

/* ---- a machine's own account ---- */

/** An Updraft that was let in to run someone's machines: it makes, starts and deletes them, and gets at nothing else of theirs. The rest is the device's own platform. */
const RUNS = 'Machines ';
const RUNS_MAY = /^(GET \/v1\/own\/machines|POST \/v1\/own\/machines(\/[0-9a-f]{12}\/(start|stop|connect))?|DELETE \/v1\/own\/machines\/[0-9a-f]{12}|POST \/v1\/sibling|GET \/v1\/me)$/;
const MACHINE = 'Machine'; // the platform of the one device that is the machine itself; every other device there is an app that controls it
export const machinesOf = async (env, owner) => (await env.DB.prepare('SELECT * FROM users WHERE owner = ? AND machine IS NOT NULL').bind(owner).all()).results;
/** Every app that was connected to a machine has to be let in again. */
async function cutOff(env, user) {
  const { results } = await env.DB.prepare('DELETE FROM devices WHERE user_id = ? AND platform != ? RETURNING id').bind(user, MACHINE).all();
  await env.DB.prepare("DELETE FROM grants WHERE user_id = ? AND kind IN ('connect', 'live')").bind(user).run();
  for (const d of results) await env.LINK.getByName(user).kick(d.id);
}
/** An app trades its link for a sign-in to the machine's account, and to nothing else. */
export async function connectUse(req, env) {
  const b = await body(req);
  if (!['Windows', 'Mac', 'iPhone'].includes(b.platform)) fail(400, 'Bad request');
  const g = await env.DB.prepare("DELETE FROM grants WHERE hash = ? AND kind IN ('connect', 'runs') AND expires > ? RETURNING user_id, kind").bind(await sha(String(b.token)), Date.now()).first();
  if (!g) fail(400, GONE);
  const token = secret(), now = Date.now(), user = await env.DB.prepare('SELECT name, machine FROM users WHERE id = ?').bind(g.user_id).first();
  await env.DB.prepare('INSERT INTO devices (id, user_id, token_hash, platform, created, seen) VALUES (?, ?, ?, ?, ?, ?)').bind(crypto.randomUUID(), g.user_id, await sha(token), (g.kind === 'runs' ? RUNS : '') + b.platform, now, now).run();
  return json(g.kind === 'runs' ? { token, server: g.user_id } : { token, name: user.name, machine: user.machine });
}
/** An app that is connected lets the same person's other devices in, each with a sign-in of its own. */
export async function siblingOf(req, env, me) {
  const { platform } = await body(req);
  const runs = me.platform.startsWith(RUNS);
  if (!(me.machine || runs) || me.platform === MACHINE || !['Windows', 'Mac', 'iPhone', 'Shared'].includes(platform)) fail(400, 'Bad request');
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ?').bind(me.id).first();
  if (n >= 50) fail(409, 'Too many devices are connected to this machine. Disconnect them on your server’s page first.');
  const token = secret(), now = Date.now();
  await env.DB.prepare('INSERT INTO devices (id, user_id, token_hash, platform, created, seen) VALUES (?, ?, ?, ?, ?, ?)').bind(crypto.randomUUID(), me.id, await sha(token), (runs ? RUNS : '') + platform, now, now).run();
  return json({ token });
}
/** Whoever takes over a machine has its token. With it they can sync that machine's chats and nothing more: not sign others out, not start over with another key. */
const MAY = /^(GET \/v1\/(me|key)|POST \/v1\/(key|live|push|limits)|(GET|PUT|DELETE) \/v1\/blobs\/[\w-]+)$/;
export async function machineMay(env, me, at) {
  if (me.platform?.startsWith(RUNS) && !RUNS_MAY.test(at)) fail(403, 'This sign-in is only for running machines.');
  if (me.platform !== MACHINE) return;
  if (!MAY.test(at)) fail(403, 'A machine can’t do that.');
}

const TICKET = 'terminal';
/** The machines service only knows owners by id; which owner is asking is decided here, never by the request. */
async function machines(req, env, me, at, id, deleteAccount) {
  if (!env.MACHINES) fail(404, 'Machines are turned off on this server.');
  if (id && id !== 'link' && !/^[0-9a-f]{12}$/.test(id)) fail(404, 'Not found');
  if (at === 'GET machines') return json(await env.MACHINES.call('GET', `/${me.id}`));
  // Lets an Updraft run them all: it makes one for all of someone's projects by itself.
  if (at === 'POST machines/:id' && req.url.endsWith('/link')) return json({ url: `${new URL(req.url).origin}/connect#${await grant(env, 'runs', me.id)}` });
  if (at === 'POST machines') {
    const name = nameOf((await body(req)).name), user = crypto.randomUUID(), token = secret();
    const made = await env.MACHINES.call('POST', `/${me.id}`, { name, token });
    const now = Date.now();
    try {
      await env.DB.batch([
        env.DB.prepare('INSERT INTO users (id, email, name, created, machine, owner) VALUES (?, ?, ?, ?, ?, ?)').bind(user, `machine:${made.id}`, name, now, made.id, me.id), // nobody's name can have a colon
        env.DB.prepare('INSERT INTO devices (id, user_id, token_hash, platform, created, seen) VALUES (?, ?, ?, ?, ?, ?)').bind(crypto.randomUUID(), user, await sha(token), MACHINE, now, now),
      ]);
    } catch (e) { await env.MACHINES.call('DELETE', `/${me.id}/${made.id}`).catch(() => {}); throw e; }
    return json(made);
  }
  if (at === 'POST machines/:id/start' || at === 'POST machines/:id/stop') return json(await env.MACHINES.call('POST', `/${me.id}/${id}/${at.split('/').pop()}`));
  const account = id && await env.DB.prepare('SELECT * FROM users WHERE machine = ? AND owner = ?').bind(id, me.id).first();
  if (at === 'DELETE machines/:id') { const r = await env.MACHINES.call('DELETE', `/${me.id}/${id}`); if (account) await deleteAccount(env, account); return json(r); }
  // Lets an Updraft in: a link that works once, to paste there. Only the owner can make one.
  if (at === 'POST machines/:id/connect') return account ? json({ url: `${new URL(req.url).origin}/connect#${await grant(env, 'connect', account.id)}` }) : fail(404, 'This machine no longer exists.');
  if (at === 'POST machines/:id/disconnect') { if (account) await cutOff(env, account.id); return json({}); }
  if (at === 'POST machines/:id/terminal') return json({ url: `${new URL(req.url).origin.replace(/^http/, 'ws')}/v1/terminal?ticket=${await grant(env, TICKET, me.id, `${me.device} ${id}`, MIN)}` });
  fail(404, 'Not found');
}
/** The terminal's own connection, let in by a ticket that works once. Gives { owner, id, device }. */
export async function terminalFor(env, ticket) {
  const g = await env.DB.prepare('DELETE FROM grants WHERE hash = ? AND kind = ? AND expires > ? RETURNING user_id, challenge').bind(await sha(String(ticket)), TICKET, Date.now()).first();
  const [device, id] = g?.challenge.split(' ') ?? [];
  return g && await env.DB.prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?').bind(device, g.user_id).first() ? { owner: g.user_id, id, device } : null;
}
