// What every part of the server uses: errors, encodings, single-use proofs, and the way back to the app after a sign-in.
export const MIN = 60e3, DAY = 864e5;

export class Fail extends Error { constructor(status, message) { super(message); this.status = status; } }
export const fail = (status, message) => { throw new Fail(status, message); };
export const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } });

export const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
export const secret = () => b64(crypto.getRandomValues(new Uint8Array(32)));
export const sha = async (text) => b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
export const sixDigits = () => {
  let n; do n = crypto.getRandomValues(new Uint32Array(1))[0]; while (n >= 4294e6); // an even spread over 0-999999
  return String(n % 1e6).padStart(6, '0');
};
export const body = async (req) => { const v = await req.json().catch(() => null); return v && typeof v === 'object' ? v : fail(400, 'Bad request'); };

/** Where to return to. Only ever a port on the user's own computer, the iPhone app, whose sign-in sheet waits for updraft://, or our own website. */
export function appOf({ port, phone, web, state, challenge } = {}) {
  port = Number(port);
  const ok = (phone || web || (Number.isInteger(port) && port >= 1024 && port <= 65535)) && /^[\w-]{20,100}$/.test(state) && /^[\w-]{43}$/.test(challenge);
  return ok ? { ...(phone ? { phone: 1 } : web ? { web: 1 } : { port }), state, challenge } : fail(400, 'Open this page from Updraft.');
}

/** A single-use proof for one account. */
export async function grant(env, kind, userId, challenge = null, keep = 10 * MIN) {
  const s = secret();
  await env.DB.prepare('INSERT INTO grants (hash, kind, user_id, challenge, expires) VALUES (?, ?, ?, ?, ?)').bind(await sha(s), kind, userId, challenge, Date.now() + keep).run();
  return s;
}
export const finish = async (env, userId, app) => ({ redirect: `${app.phone ? 'updraft://signed-in' : app.web ? '/login/done' : `http://127.0.0.1:${app.port}/`}?code=${await grant(env, 'code', userId, app.challenge)}&state=${app.state}` });
