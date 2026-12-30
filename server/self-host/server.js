// The management page's behaviour, see server.html. Names come from people, so everything is put in as text, never as HTML.
import { newKey, openKey, saveKey } from '/key.js';

const $ = (id) => document.getElementById(id);
let me, account;

async function api(method, path, data) {
  const r = await fetch(`/v1/${path}`, { method, ...(data && { body: JSON.stringify(data), headers: { 'content-type': 'application/json' } }) }).catch(() => { throw new Error('Can’t reach the server. Check your connection and try again.'); });
  const v = await r.json().catch(() => ({}));
  if (r.status === 401) { location.replace('/login'); return new Promise(() => {}); }
  if (!r.ok) throw new Error(v.error || 'Something went wrong. Try again.');
  return v;
}
/** An element: el('small', { title }, 'text', child, …) */
function el(tag, props, ...inside) { const e = Object.assign(document.createElement(tag), props); e.append(...inside.filter((x) => x != null)); return e; }
const button = (text, fn, props) => el('button', { className: 'btn small', ...props, onclick: (e) => run(e.currentTarget, fn) }, text);
/** Does something for a pressed button, with its error at the top of the page. */
async function run(pressed, fn) {
  $('err').textContent = ''; pressed.disabled = true;
  try { await fn(); } catch (e) { $('err').textContent = e.message; $('err').scrollIntoView({ block: 'nearest' }); }
  pressed.disabled = false;
}
function ago(t) {
  const m = Math.max(0, Math.round((Date.now() - t) / 60e3)), say = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  return m < 2 ? 'just now' : m < 60 ? say(m, 'minute') : m < 2880 ? say(Math.round(m / 60), 'hour') : say(Math.round(m / 1440), 'day');
}
const size = (n) => (n < 1e6 ? `${Math.ceil(n / 1e3)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(1)} GB`);
const row = (name, about, ...rest) => el('li', {}, ...rest.filter((x) => x?.className?.startsWith('dot')), el('div', { className: 'what' }, el('span', {}, name), el('small', {}, about)), ...rest.filter((x) => x && !x.className?.startsWith('dot')));
const fill = (id, rows, none) => $(id).replaceChildren(...(rows.length ? rows : [el('li', { className: 'none' }, none)]));

/** Asks in a box. work(): what the main button does; the box stays open with the error if that fails. Resolves to false when cancelled. */
function ask({ title, text = '', yes, more = [], work = () => {}, no = 'Cancel' }) {
  $('boxtitle').textContent = title; $('boxtext').textContent = text; $('boxyes').textContent = yes; $('boxerr').textContent = '';
  $('boxno').hidden = !no; $('boxno').textContent = no;
  $('boxmore').replaceChildren(...more);
  const box = $('box'), form = box.querySelector('form');
  return new Promise((done) => {
    let ok = false;
    form.onsubmit = async (e) => {
      e.preventDefault(); $('boxyes').disabled = true; $('boxerr').textContent = '';
      try { await work(); ok = true; box.close(); } catch (x) { $('boxerr').textContent = x.message; }
      $('boxyes').disabled = false;
    };
    $('boxno').onclick = () => box.close();
    box.onclose = () => { $('boxmore').replaceChildren(); done(ok); };
    box.showModal();
  });
}
const copy = (get, text = 'Copy') => el('button', { type: 'button', className: 'btn small', onclick: async (e) => { const b = e.currentTarget; await navigator.clipboard.writeText(get()); b.textContent = 'Copied'; } }, text);
/** A link that works once, to copy or scan. */
async function showLink(title, text, url) {
  const { renderSVG } = await import('/vendor/qr.js');
  const qr = el('div', { className: 'qr' }); qr.setAttribute('role', 'img'); qr.setAttribute('aria-label', 'The link as a QR code');
  qr.innerHTML = renderSVG(url, { border: 2 }); // squares only: the library draws the text, it doesn't write it
  await ask({ title, text, yes: 'Done', no: '', more: [el('input', { className: 'mono', readOnly: true, value: url, ariaLabel: 'Link', onfocus: (e) => e.target.select() }), copy(() => url, 'Copy link'), qr] });
}

const DO = {
  async joinLink() { await showLink('Sign in on another device', 'Open this link there, or scan it with a phone. It works once, for 10 minutes. Anyone who opens it is signed in as you.', (await api('POST', 'own/link', {})).url); },
  async addPasskey() { location.href = (await api('POST', 'passkeys', {})).url; },
  async addKey() {
    const key = newKey(), saved = el('input', { type: 'checkbox', required: true });
    const file = el('button', { type: 'button', className: 'btn small', onclick: () => saveKey(me.name, key) }, 'Save as a file');
    if (await ask({ title: 'Your new key', text: 'Keep it in your password manager. It can’t be shown again, and anyone who has it can sign in as you.', yes: 'Add this key',
      more: [el('input', { className: 'mono', readOnly: true, value: key, ariaLabel: 'Key' }), copy(() => key), file, el('label', { className: 'tick' }, saved, 'I saved my key')],
      work: async () => { const k = await openKey(key); await api('POST', 'own/keys', { key: k.key, sig: await k.sign('new key', account.id) }); } })) await showMe();
  },
  async invite() {
    const name = el('input', { required: true, maxLength: 40, autocomplete: 'off' }), admin = el('input', { type: 'checkbox' });
    let url;
    if (await ask({ title: 'Invite someone', text: 'They get a link to make an account on this server.', yes: 'Make the link',
      more: [el('label', {}, 'Name', name), el('label', { className: 'tick' }, admin, 'Can manage this server')],
      work: async () => { url = (await api('POST', 'own/people', { name: name.value, admin: admin.checked })).url; } })) { await showPeople(); await showLink('Send them this link', 'It works once, for 3 days. Send it in a way only they can read.', url); }
  },
  useServer,
  async newMachine() {
    const name = el('input', { required: true, maxLength: 40, autocomplete: 'off', value: 'My machine' });
    if (await ask({ title: 'New machine', yes: 'Create', more: [el('label', {}, 'Name', name)], work: () => api('POST', 'own/machines', { name: name.value }) })) await showMachines();
  },
};

/* ---- the lists ---- */

const PLATFORM = { Web: 'Browser' };
async function showMe() {
  [me, account] = await Promise.all([api('GET', 'own'), api('GET', 'me')]);
  // Their apps use this server for Claude but sync elsewhere: the chats are there, and an account here would look empty.
  const on = account.devices.map((d) => d.platform);
  if (on.some((p) => p.startsWith('Machines ')) && !on.some((p) => /^(Windows|Mac|iPhone)$/.test(p))) $('chats').href = 'https://buildwithupdraft.com/app/';
  $('me').textContent = me.name; $('address').textContent = location.origin;
  fill('keylist', [
    ...me.keys.map((k) => row('Sign-in key', `Added ${ago(k.created)}, ${k.used ? `used ${ago(k.used)}` : 'not used yet'}`, me.keys.length > 1 && button('Remove', async () => { if (await ask({ title: 'Remove this key?', text: 'It no longer signs you in. Devices that are signed in stay signed in.', yes: 'Remove', work: () => api('DELETE', `own/keys/${k.id}`) })) await showMe(); }))),
    ...account.passkeys.map((k) => row('Passkey', `Added ${ago(k.created)}`, button('Remove', async () => { if (await ask({ title: 'Remove this passkey?', text: 'It no longer signs you in.', yes: 'Remove', work: () => api('DELETE', `passkeys/${k.id}`) })) await showMe(); }))),
  ], 'No keys yet.');
  fill('devicelist', account.devices.map((d) => (d.id === account.device ? row(PLATFORM[d.platform] ?? d.platform, 'This browser')
    : row(PLATFORM[d.platform] ?? d.platform, `Last seen ${ago(d.seen)}`, button('Sign out', async () => { if (await ask({ title: 'Sign out this device?', text: 'It keeps what it already has, but stops syncing.', yes: 'Sign out', work: () => api('DELETE', `devices/${d.id}`) })) await showMe(); })))));
}
async function showPeople() {
  const { people } = await api('GET', 'own/people');
  fill('peoplelist', people.map((p) => row(p.admin ? `${p.name} (admin)` : p.name, p.keys || p.devices ? `${p.seen ? `Last seen ${ago(p.seen)}` : 'Not seen yet'}, ${size(p.bytes)} synced` : 'Invited, hasn’t signed in yet',
    ...(p.id === account.id ? [] : [
      button('New link', async () => { let url; if (await ask({ title: `New sign-in link for ${p.name}?`, text: 'For a lost or stolen key. Their keys stop working and all their devices are signed out. What they synced stays.', yes: 'Make the link', work: async () => { url = (await api('POST', `own/people/${p.id}/link`, {})).url; } })) { await showPeople(); await showLink('Send them this link', 'It works once, for 3 days. Send it in a way only they can read.', url); } }),
      button('Remove', async () => { if (await ask({ title: `Remove ${p.name}?`, text: 'This deletes their account, everything they synced to this server and their machines. It can’t be undone. Their own computers keep their files.', yes: 'Remove', work: () => api('DELETE', `own/people/${p.id}`) })) await showPeople(); }),
    ]))));
}
async function showStatus() {
  const s = await api('GET', 'own/status'), facts = { Version: s.version, Addresses: s.addresses.join(', '), 'Synced data': size(s.used), 'Free disk space': `${size(s.free)} of ${size(s.disk)}` };
  $('facts').replaceChildren(...Object.entries(facts).flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]));
}
/** Signing in is done by the programs themselves, in the machine's own terminal: this page never sees a login. */
const SIGN_IN = {
  claude: 'clear; claude auth login --claudeai\r', // without Claude Code's setup questions
  // And a name for commits, with GitHub's address that keeps the real one private, unless there is one already.
  // No input, so gh asks nothing: it shows the code and waits. The page is a link you can click.
  github: 'clear; printf "Open \\e]8;;https://github.com/login/device\\e\\\\\\\\github.com/login/device\\e]8;;\\e\\\\\\\\ and enter the code below. It can take a moment to go on after that.\\n\\n"; gh auth login --hostname github.com --git-protocol https --scopes workflow --web < /dev/null && gh auth setup-git && { git config --global user.email || { git config --global user.name "$(gh api user --jq \'.name // .login\')"; git config --global user.email "$(gh api user --jq \'"\\(.id)+\\(.login)@users.noreply.github.com"\')"; }; } && echo "Done, you can close this."\r',
};
const STATE = { on: 'On', off: 'Off', stopping: 'Shutting down…' };
let polling;
async function showMachines() {
  clearTimeout(polling);
  const { machines, room, problem, size: each } = await api('GET', 'own/machines'), act = (m, what) => async () => { await api('POST', `own/machines/${m.id}/${what}`, {}); await showMachines(); };
  fill('machinelist', machines.map((m) => row(m.name, `${STATE[m.state]}, ${size(m.used)} on disk`, el('span', { className: `dot ${m.state}` }),
    m.state === 'on' && button('Open', () => openTerminal(m), { className: 'btn small primary' }), m.state === 'on' && button('Sign in to Claude', () => openTerminal(m, SIGN_IN.claude)), m.state === 'on' && button('Sign in to GitHub', () => openTerminal(m, SIGN_IN.github)), m.state === 'on' && button('Shut down', act(m, 'stop')), m.state === 'off' && button('Start', act(m, 'start')),
    m.state === 'off' && button('Delete', async () => { if (await ask({ title: `Delete ${m.name}?`, text: 'Everything on it is gone for good, also work that isn’t pushed yet.', yes: 'Delete', work: () => api('DELETE', `own/machines/${m.id}`) })) await showMachines(); }))),
  problem ?? `No machines yet. This server has room for ${Math.min(room.make, room.start)} now, each with ${each.cpus} processors, ${each.memory} MB of memory and up to ${each.disk} GB of disk.`);
  document.querySelector('[data-do=newMachine]').disabled = !!problem;
  if (machines.some((m) => m.state === 'stopping')) polling = setTimeout(() => showMachines().catch(() => {}), 2e3);
}

/** The link that lets an Updraft use this server for its projects. Making one doesn't bother the ones that are connected already. */
async function useServer() {
  const { url } = await api('POST', 'own/machines/link', {});
  await showLink('Connect Updraft', 'In Updraft, open Account and sync, and paste this link under “Your server for Claude”. It works once, for 10 minutes. Your other computers with that account are connected by themselves.', url);
}

/* ---- a machine's terminal ---- */

let closeTerminal;
async function openTerminal(m, type = '') {
  const [{ Terminal }, { FitAddon }, { url }] = await Promise.all([import('/vendor/xterm.js'), import('/vendor/fit.js'), api('POST', `own/machines/${m.id}/terminal`, {})]);
  const css = getComputedStyle(document.documentElement);
  const term = new Terminal({ fontFamily: css.getPropertyValue('--mono'), fontSize: 14, scrollback: 5000, cursorBlink: true, theme: { background: '#0e0d0c', foreground: '#f3efec' } }), fit = new FitAddon();
  $('termname').textContent = m.name; $('termstate').textContent = 'Connecting…'; $('term').hidden = false; $('page').inert = true;
  term.loadAddon(fit); term.open($('screen')); fit.fit(); term.focus();
  const ws = new WebSocket(url), text = new TextEncoder();
  ws.binaryType = 'arraybuffer';
  const tell = () => ws.readyState === 1 && ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
  const watch = new ResizeObserver(() => fit.fit()); watch.observe($('screen'));
  term.onResize(tell);
  term.onData((d) => ws.readyState === 1 && ws.send(text.encode(d)));
  term.onBinary((d) => ws.readyState === 1 && ws.send(Uint8Array.from(d, (c) => c.charCodeAt(0))));
  ws.onopen = () => { $('termstate').textContent = ''; tell(); };
  let seen = '';
  ws.onmessage = (e) => {
    term.write(new Uint8Array(e.data));
    if (!type) return;
    // Only at an empty prompt: something else may be open there.
    seen = (seen + new TextDecoder().decode(e.data)).slice(-4000);
    if (/\$ $/.test(seen.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, ''))) { ws.send(text.encode(type)); type = ''; }
  };
  ws.onclose = (e) => { $('termstate').textContent = e.reason || 'Disconnected. Close this and open it again.'; };
  closeTerminal = () => { ws.onclose = null; ws.close(); watch.disconnect(); term.dispose(); $('term').hidden = true; $('page').inert = false; closeTerminal = null; showMachines().catch(() => {}); };
}
$('termclose').onclick = () => closeTerminal?.();

for (const b of document.querySelectorAll('[data-do]')) b.onclick = () => run(b, DO[b.dataset.do]);
$('copyaddress').onclick = async (e) => { const b = e.currentTarget; await navigator.clipboard.writeText(location.origin); b.textContent = 'Copied'; };
$('out').onclick = async () => { await fetch('/login/out', { method: 'POST' }); location.replace('/login'); };

try {
  await showMe();
  $('page').hidden = false;
  document.querySelector('[data-do=addPasskey]').hidden = !window.PublicKeyCredential?.parseCreationOptionsFromJSON;
  $('machines').hidden = !me.machines; $('people').hidden = $('status').hidden = !me.admin;
  await Promise.all([me.machines && showMachines(), me.admin && showPeople(), me.admin && showStatus()]);
  // From Updraft, to sign in to Claude (#terminal) or GitHub (#github) on a machine.
  const [, to, id] = /^#(terminal|github)=([0-9a-f]{12})$/.exec(location.hash) ?? [], m = id && me.machines && (await api('GET', 'own/machines')).machines.find((x) => x.id === id && x.state === 'on');
  if (id) history.replaceState(null, '', location.pathname);
  if (m) await openTerminal(m, SIGN_IN[to] ?? SIGN_IN.claude);
} catch (e) { $('page').hidden = false; $('err').textContent = e.message; }
