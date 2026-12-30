// Sign-in keys, for a server someone runs themselves (server/src/own.js). A key is 32 random bytes; the pair made from it signs, and only
// its public half ever leaves the browser.
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const PKCS8 = [0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20]; // what comes before the 32 bytes of an Ed25519 key

export const newKey = () => `updraft-key-${b64(crypto.getRandomValues(new Uint8Array(32)))}`;
/** { key: the public half, sign(what, challenge) } */
export async function openKey(text) {
  const seed = text.replace(/\s/g, '').match(/^(?:updraft-key-)?([\w-]{43})$/)?.[1];
  if (!seed) throw new Error('That isn’t a whole key. It starts with updraft-key- and has 43 characters after that.');
  let k, jwk;
  try {
    k = await crypto.subtle.importKey('pkcs8', new Uint8Array([...PKCS8, ...unb64(seed)]), 'Ed25519', true, ['sign']);
    jwk = await crypto.subtle.exportKey('jwk', k);
  } catch { throw new Error('This browser is too old for sign-in keys. Update it, or use another one.'); }
  // The same text as toSign in server/src/own.js
  return { key: jwk.x, sign: async (what, challenge) => b64(await crypto.subtle.sign('Ed25519', k, new TextEncoder().encode(`updraft ${what}\n${location.origin}\n${challenge}`))) };
}
/** As a small text file, for who has no password manager. */
export function saveKey(name, key) {
  const a = Object.assign(document.createElement('a'), { download: `updraft-key-${location.hostname}.txt`, href: `data:text/plain;charset=utf-8,${encodeURIComponent(`Updraft sign-in key for ${name} at ${location.origin}\nAnyone who has it can sign in as you.\n\n${key}\n`)}` });
  a.click();
}
