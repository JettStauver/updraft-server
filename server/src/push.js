// Notifications to the phones of an account, through Apple (APNs). What computers send is sealed for the phone, so the text here is
// only what shows if it can't be opened.
const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const part = (v) => b64(new TextEncoder().encode(JSON.stringify(v)));

export const KINDS = {
  ask: ['Claude has a question', 'Open Updraft to answer it.'],
  claude: ['Message from Claude', 'Open Updraft to read it.'],
  done: ['Claude is done', 'Open Updraft to see the result.'],
  reset: ['Claude limit reset', ''],
};

let jwt = { at: 0, text: '' }; // Apple wants the same one for at least 20 minutes and at most an hour
async function bearer(env) {
  if (Date.now() - jwt.at < 40 * 60e3) return jwt.text;
  const der = Uint8Array.from(atob(env.APNS_KEY.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const text = `${part({ alg: 'ES256', kid: env.APNS_KEY_ID })}.${part({ iss: env.APNS_TEAM, iat: Math.floor(Date.now() / 1000) })}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(text));
  jwt = { at: Date.now(), text: `${text}.${b64(new Uint8Array(sig))}` };
  return jwt.text;
}

/** To every phone of this account that wants this kind, except the device it came from. */
export async function pushAll(env, userId, kind, { from = '', chat = '', sealed, title = KINDS[kind][0], body = KINDS[kind][1] } = {}) {
  if (!env.APNS_KEY || !env.APNS_KEY_ID) return; // not set up yet
  const { results } = await env.DB.prepare('SELECT id, push_token, push_test FROM devices WHERE user_id = ?1 AND id != ?2 AND push_token IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(push_wants) WHERE value = ?3)').bind(userId, from, kind).all();
  if (!results.length) return;
  const payload = JSON.stringify({ aps: { alert: { title, body }, sound: 'default', 'thread-id': chat || kind, ...(sealed && { 'mutable-content': 1 }) }, kind, chat, sealed });
  const authorization = `bearer ${await bearer(env)}`;
  await Promise.all(results.map(async (d) => {
    const host = env.APNS_HOST || (d.push_test ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com');
    try {
      const r = await fetch(`${host}/3/device/${d.push_token}`, { method: 'POST', body: payload, headers: { authorization, 'apns-topic': env.APNS_TOPIC, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600) } });
      if (r.ok) return;
      const { reason } = await r.json().catch(() => ({}));
      console.error('push', r.status, reason);
      // The app was removed, or the phone got a new address: the app registers again when it opens.
      if (r.status === 410 || reason === 'BadDeviceToken') await env.DB.prepare('UPDATE devices SET push_token = NULL WHERE id = ? AND push_token = ?').bind(d.id, d.push_token).run();
    } catch (e) { console.error('push', String(e)); }
  }));
}
