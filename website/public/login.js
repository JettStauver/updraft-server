// The sign-in page's behaviour, see login.html.
const $ = (id) => document.getElementById(id), q = new URLSearchParams(location.search), at = location.pathname, token = location.hash.slice(1);
const passkeys = !!window.PublicKeyCredential?.parseRequestOptionsFromJSON;
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const kept = () => { try { return JSON.parse(localStorage.getItem('signin')); } catch { return null; } };
let app, attempt, done;
const own = 'own' in document.documentElement.dataset; // a server someone runs themselves: a sign-in key instead of email and Google
const keys = own ? await import('/key.js') : null;

/** Who is signing in: the app that opened this page, or this browser itself, which then keeps the proof that it is the one that started. */
async function whoAsks() {
  if (q.get('port') || q.get('phone')) return { ...(q.get('phone') ? { phone: 1 } : { port: q.get('port') }), state: q.get('state'), challenge: q.get('challenge') };
  const [verifier, state] = [0, 0].map(() => b64(crypto.getRandomValues(new Uint8Array(32))));
  const challenge = b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  localStorage.setItem('signin', JSON.stringify({ verifier, state }));
  return { web: 1, state, challenge };
}
function show(id, title, lead = '') {
  for (const s of document.querySelectorAll('section')) s.hidden = s.id !== id;
  $('title').textContent = title; $('err').textContent = '';
  $('lead').textContent = lead; $('lead').hidden = !lead;
  document.querySelector('section:not([hidden]) input')?.focus();
}
async function post(path, data) {
  const r = await fetch('/login/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }).catch(() => { throw new Error('No connection. Check your internet and try again.'); });
  const v = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(v.error || 'Something went wrong. Try again.');
  return v;
}
const on = (id, event, fn) => $(id).addEventListener(event, async (e) => {
  e.preventDefault(); $('err').textContent = '';
  const pressed = event === 'submit' ? e.target.querySelector('.btn') : e.currentTarget, buttons = [...document.querySelectorAll('button')];
  for (const b of buttons) b.disabled = true;
  pressed.setAttribute('aria-busy', 'true');
  try { await fn(); } catch (x) { $('err').textContent = x.name === 'NotAllowedError' ? 'That was cancelled, or this device has no passkey for Updraft yet. Sign in another way to add one.' : x.message; }
  for (const b of buttons) b.disabled = false;
  pressed.removeAttribute('aria-busy');
});
const start = () => show(own ? 'own' : 'start', 'Sign in to Updraft', app.web ? 'See your chats and answer Claude from any browser.' : app.phone ? '' : 'This signs in the Updraft app on this computer.');
const leave = () => { show('', done.redirect.startsWith('/') ? 'Signing you in…' : 'Going back to Updraft…', done.redirect.startsWith('/') ? '' : 'You can close this tab once Updraft opens.'); location.href = done.redirect; };
function signedIn(r) {
  done = r;
  if (r.enroll && passkeys) show('offer', 'Sign in faster next time', 'A passkey lets you use your fingerprint, face or PIN instead of an email. You can add one on each device.');
  else leave();
}
async function mail(email) {
  attempt = { email, id: (await post('email', { ...app, email })).id };
  show('sent', 'Check your email');
  $('lead').hidden = false;
  $('lead').append('We sent an email to ', Object.assign(document.createElement('strong'), { textContent: email }), app.phone ? '. Type the code from it here.' : app.web ? '. Open its link in this browser, or type the code here.' : '. Open its link on this computer, or type the code here.');
}
const code = async () => signedIn(await post('code', { id: attempt.id, code: $('code').value }));

on('mail', 'submit', () => mail($('email').value.trim()));
on('codes', 'submit', code);
$('code').addEventListener('input', (e) => { if (/^\d{6}$/.test(e.target.value.replace(/\s/g, ''))) $('codes').requestSubmit(); });
on('resend', 'click', async () => { await mail(attempt.email); $('code').value = ''; });
on('again', 'click', () => { $('code').value = ''; start(); });
const passkey = async () => {
  const { id, options } = await post('passkey-options', app);
  const c = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
  signedIn(await post('passkey', { id, response: c.toJSON() }));
};
on('passkey', 'click', passkey);
on('ownpasskey', 'click', passkey);
on('google', 'click', async () => { location.href = (await post('google', app)).url; });
on('confirm', 'click', async () => signedIn(await post('confirm', { token })));
on('add', 'click', async () => {
  let had = false;
  const { options } = await post('enroll-options', { enroll: done.enroll });
  try {
    const c = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
    await post('enroll', { enroll: done.enroll, response: c.toJSON() });
  } catch (x) { if (x.name === 'NotAllowedError') throw new Error('Cancelled.'); if (x.name !== 'InvalidStateError') throw x; had = true; } // this device already has one
  if (done.redirect) return leave();
  if (had) throw new Error('There’s already a passkey for Updraft there. Try again and choose another place, such as your phone or a security key.');
  show('', 'Passkey added', 'Close this tab and go back to Updraft.');
});
on('skip', 'click', leave);
$('passkey').hidden = $('ownpasskey').hidden = !passkeys;

/* ---- on your own server ---- */

on('keys', 'submit', async () => {
  const k = await keys.openKey($('key').value), { id, challenge } = await post('key-options', app);
  signedIn(await post('key', { id, key: k.key, sig: await k.sign('sign-in', challenge) }));
  $('key').value = '';
});
on('continue', 'click', async () => signedIn(at === '/login/join' ? await post('join', { ...app, token }) : await post('continue', app)));
on('other', 'click', start);
on('copy', 'click', async () => { await navigator.clipboard.writeText($('newkey').value); $('copy').textContent = 'Copied'; });
on('download', 'click', () => keys.saveKey($('newname').value, $('newkey').value));
on('save', 'submit', async () => { // only now does the link get used up: until then, opening it again starts over
  const k = await keys.openKey($('newkey').value);
  signedIn(await post('invite', { ...app, token, key: k.key, sig: await k.sign('new key', token) }));
});
if (own) $('legal').hidden = true; // Updraft's terms are about Updraft's cloud

const stuck = (title, why) => { show('retry', title); $('err').textContent = why; };
if (at === '/login/link') {
  if (q.get('web') && !kept()) stuck('Open this in your other browser', 'You started signing in somewhere else. Open the link there, or type the code from the email there.');
  else show('link', 'Finish signing in', q.get('web') ? 'This signs you in to Updraft in this browser.' : 'This signs in the Updraft app on this computer.');
} else if (at === '/login/add') {
  done = { enroll: token };
  $('skip').hidden = true;
  if (passkeys) show('offer', 'Add a passkey', 'Sign in with your fingerprint, face or PIN instead of an email.'); else show('', 'This browser can’t use passkeys', 'Try another browser.');
} else if (at === '/login/done') {
  show('', 'Signing you in…');
  const mine = kept();
  try {
    if (!mine || mine.state !== q.get('state')) throw new Error('This sign-in was started somewhere else, or was already used.');
    localStorage.removeItem('signin');
    await post('session', { code: q.get('code'), verifier: mine.verifier });
    location.replace(own ? '/server' : '/app/');
  } catch (x) { stuck('That didn’t work', x.message); }
} else if (own && at === '/login/invite') {
  try {
    const { name } = await post('invite-look', { token });
    app = await whoAsks();
    $('newname').value = name; $('newkey').value = keys.newKey();
    show('made', `Welcome, ${name}`, 'This key is how you sign in on this server. Keep it in your password manager. It can’t be shown again, and anyone who has it can sign in as you.');
  } catch (x) { stuck('This link doesn’t work', x.message); }
} else if (own && at === '/login/join') {
  app = await whoAsks();
  $('other').hidden = true;
  show('known', 'Sign in on this device', 'You made this link on a device that is signed in.');
} else {
  app = await whoAsks();
  const { name } = own ? await post('who', {}).catch(() => ({})) : {};
  if (name) show('known', `Continue as ${name}?`, app.web ? '' : app.phone ? 'This signs in the Updraft app on this phone.' : 'This signs in the Updraft app on this computer.'); else start();
  if (q.get('error') === 'google') $('err').textContent = 'Signing in with Google didn’t work. Try again, or use your email.';
}
