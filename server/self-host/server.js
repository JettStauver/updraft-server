// The management page's behaviour, see server.html. Names come from people, so everything is put in as text, never as HTML.
import { newKey, openKey, saveKey } from '/key.js';
import { signIn, atPrompt, follow } from '/signin.js';

const $ = (id) => document.getElementById(id);
let me, account, elsewhere;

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
  elsewhere = on.some((p) => p.startsWith('Machines ')) && !on.some((p) => /^(Windows|Mac|iPhone)$/.test(p));
  if (elsewhere) $('chats').href = 'https://buildwithupdraft.com/app/';
  $('me').textContent = me.name; $('address').textContent = location.origin;
  fill('keylist', [
    ...me.keys.map((k) => row('Sign-in key', `Added ${ago(k.created)}, ${k.used ? `used ${ago(k.used)}` : 'not used yet'}`, me.keys.length > 1 && button('Remove', async () => { if (await ask({ title: 'Remove this key?', text: 'It no longer signs you in. Devices that are signed in stay signed in.', yes: 'Remove', work: () => api('DELETE', `own/keys/${k.id}`) })) await showMe(); }))),
    ...account.passkeys.map((k) => row('Passkey', `Added ${ago(k.created)}`, button('Remove', async () => { if (await ask({ title: 'Remove this passkey?', text: 'It no longer signs you in.', yes: 'Remove', work: () => api('DELETE', `passkeys/${k.id}`) })) await showMe(); }))),
  ], 'No keys yet.');
  fill('devicelist', account.devices.map((d) => (d.id === account.device ? row(PLATFORM[d.platform] ?? d.platform, 'This browser')
    : row(PLATFORM[d.platform] ?? d.platform, `Last seen ${ago(d.seen)}`, button('Sign out', async () => { if (await ask({ title: 'Sign out this device?', text: 'It keeps what it already has, but stops syncing.', yes: 'Sign out', work: () => api('DELETE', `devices/${d.id}`) })) await showMe(); })))));
}
async function rename() {
  const name = el('input', { required: true, maxLength: 40, autocomplete: 'off', value: me.name });
  if (await ask({ title: 'Your name on this server', yes: 'Save', more: [el('label', {}, 'Name', name)], work: () => api('POST', 'own/name', { name: name.value }) })) { await showMe(); await showPeople(); }
}
async function showPeople() {
  const { people } = await api('GET', 'own/people');
  fill('peoplelist', people.map((p) => row(p.name + (p.id === account.id ? ' (you)' : p.admin ? ' (admin)' : ''), p.id === account.id && elsewhere ? 'Uses this server for Claude. Chats and settings sync through Updraft’s cloud, not here.' : p.keys || p.devices ? `${p.seen ? `Last seen ${ago(p.seen)}` : 'Not seen yet'}, ${p.bytes ? `${size(p.bytes)} synced` : 'nothing synced here yet'}` : 'Invited, hasn’t signed in yet',
    ...(p.id === account.id ? [button('Rename', rename)] : [
      button('New link', async () => { let url; if (await ask({ title: `New sign-in link for ${p.name}?`, text: 'For a lost or stolen key. Their keys stop working and all their devices are signed out. What they synced stays.', yes: 'Make the link', work: async () => { url = (await api('POST', `own/people/${p.id}/link`, {})).url; } })) { await showPeople(); await showLink('Send them this link', 'It works once, for 3 days. Send it in a way only they can read.', url); } }),
      button('Remove', async () => { if (await ask({ title: `Remove ${p.name}?`, text: 'This deletes their account, everything they synced to this server and their machines. It can’t be undone. Their own computers keep their files.', yes: 'Remove', work: () => api('DELETE', `own/people/${p.id}`) })) await showPeople(); }),
    ]))));
}
async function showStatus() {
  const s = await api('GET', 'own/status'), facts = { Version: s.version, Addresses: s.addresses.join(', '), 'Synced data': size(s.used), 'Free disk space': `${size(s.free)} of ${size(s.disk)}` };
  $('facts').replaceChildren(...Object.entries(facts).flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]));
}
/** Which sign-ins this browser saw finish on a machine: those aren't offered again. The app still leads to them when a login runs out. */
const signedIn = (m) => (localStorage[`signed-in-${m.id}`] ?? '').split(' ');
const remember = (m, kind, yes) => { localStorage[`signed-in-${m.id}`] = [...signedIn(m).filter((k) => k && k !== kind), ...(yes ? [kind] : [])].join(' '); };
const STATE = { on: 'On', off: 'Off', stopping: 'Shutting down…' };
let polling;
async function showMachines() {
  clearTimeout(polling);
  const { machines, room, problem, direct, size: each } = await api('GET', 'own/machines'), act = (m, what) => async () => { await api('POST', `own/machines/${m.id}/${what}`, {}); await showMachines(); };
  fill('machinelist', machines.map((m) => row(m.name, `${STATE[m.state]}, ${size(m.used)} on disk${direct ? ', without a virtual machine' : ''}`, el('span', { className: `dot ${m.state}` }),
    m.state === 'on' && button('Open', () => openTerminal(m), { className: 'btn small primary' }), m.state === 'on' && !signedIn(m).includes('claude') && button('Sign in to Claude', () => openTerminal(m, 'claude')), m.state === 'on' && !signedIn(m).includes('github') && button('Sign in to GitHub', () => openTerminal(m, 'github')), m.state === 'on' && button('Shut down', act(m, 'stop')), m.state === 'off' && button('Start', act(m, 'start')),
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
/** The panel above the terminal while signing in, see signin.js. For GitHub the terminal itself stays out of sight, unless asked for. */
function signInPanel(kind, again) {
  const name = { claude: 'Claude', github: 'GitHub' }[kind], show = (open) => { $('term').classList.toggle('folded', !open); };
  const tell = (title, text, ...more) => { $('signin').replaceChildren(el('h2', {}, title), el('p', {}, text), ...more); };
  const go = (text, href, props) => el('a', { className: 'btn primary', href, target: '_blank', rel: 'noopener noreferrer', ...props }, text);
  const peek = () => el('button', { className: 'btn small', onclick: (e) => { show(true); e.currentTarget.remove(); } }, 'Show the terminal');
  let was = '';
  $('signin').hidden = false; show(kind === 'claude');
  return ({ state, code, link }) => {
    if (was === (was = JSON.stringify([state, code, link]))) return;
    if (state === 'busy') { show(true); tell('Waiting for the terminal', `If a program is open in it, close that first. Then signing in to ${name} starts by itself.`); }
    else if (state === 'starting') tell(`Sign in to ${name}`, 'One moment…', ...(kind === 'github' ? [peek()] : []));
    else if (state === 'done') { show(false); tell(`Signed in to ${name}`, 'It stays signed in on this machine, for all your projects.', el('button', { className: 'btn primary', onclick: () => closeTerminal?.() }, 'Close')); $('signin').querySelector('button').focus(); }
    else if (state === 'failed') { show(true); tell('That didn’t work', 'The terminal below says why.', el('button', { className: 'btn primary', onclick: again }, 'Try again')); }
    else if (kind === 'github') {
      const copy = async () => { await navigator.clipboard?.writeText(code); note.textContent = 'Copied. Paste it on GitHub’s page. This screen goes on by itself, which can take a moment.'; };
      const note = el('p', { role: 'status' }, 'The button copies this code and opens GitHub. Paste it there and approve.');
      $('signin').replaceChildren(el('h2', {}, 'Sign in to GitHub'), el('code', { className: 'code' }, code), note, go('Copy code and open GitHub', 'https://github.com/login/device', { onclick: () => { copy().catch(() => { note.textContent = 'Couldn’t copy the code. Type it over on GitHub’s page.'; }); } }), peek());
      $('signin').querySelector('a').focus();
    } else {
      tell('Sign in to Claude', 'Sign in on Claude’s page and copy the code it gives you. Come back, paste it in the terminal below and press Enter. The code goes straight to Claude Code.', go('Open Claude’s sign-in page', link, { onclick: () => $('screen').querySelector('textarea')?.focus() }));
      $('signin').querySelector('a').focus();
    }
  };
}
async function openTerminal(m, kind, again) {
  if (again) remember(m, kind, false);
  const [{ Terminal }, { FitAddon }, { url }] = await Promise.all([import('/vendor/xterm.js'), import('/vendor/fit.js'), api('POST', `own/machines/${m.id}/terminal`, {})]);
  const css = getComputedStyle(document.documentElement);
  const term = new Terminal({ fontFamily: css.getPropertyValue('--mono'), fontSize: 14, scrollback: 5000, cursorBlink: true, theme: { background: '#0e0d0c', foreground: '#f3efec' } }), fit = new FitAddon();
  $('termname').textContent = m.name; $('termstate').textContent = 'Connecting…'; $('term').hidden = false; $('page').inert = true;
  const ws = new WebSocket(url), text = new TextEncoder(), send = (d) => ws.readyState === 1 && ws.send(text.encode(d));
  let typed = false, over = false, seen = '', out = new TextDecoder(), replay = true, timer;
  const panel = kind && signInPanel(kind, () => { typed = over = false; look(); term.focus(); });
  panel?.({ state: 'starting' });
  term.loadAddon(fit); term.open($('screen')); fit.fit(); term.focus();
  ws.binaryType = 'arraybuffer';
  const tell = () => ws.readyState === 1 && ws.send(JSON.stringify({ cols: term.cols, rows: term.rows }));
  const watch = new ResizeObserver(() => fit.fit()); watch.observe($('screen'));
  term.onResize(tell);
  // Opening shows what was printed before. Programs asked the terminal things in there ("where is the cursor?"): answering now would type the answer at the prompt.
  for (const id of [{ final: 'n' }, { prefix: '?', final: 'n' }, { final: 'c' }, { prefix: '>', final: 'c' }, { prefix: '>', final: 'q' }, { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' }]) term.parser.registerCsiHandler(id, () => replay);
  term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, () => replay);
  for (const id of [4, 10, 11, 12]) term.parser.registerOscHandler(id, (d) => replay && d.includes('?'));
  // Copy and paste as everywhere else: Ctrl+C copies when something is selected and stops the program when not. The browser does the rest.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !(e.ctrlKey || e.metaKey) || e.altKey) return true;
    if (e.code === 'KeyC' && term.hasSelection()) { setTimeout(() => term.clearSelection()); return false; }
    return e.code !== 'KeyV';
  });
  term.onData(send);
  term.onBinary((d) => ws.readyState === 1 && ws.send(Uint8Array.from(d, (c) => c.charCodeAt(0))));
  /** Types the sign-in once there is an empty prompt (something else may be open), and follows it from there. */
  function look() {
    if (!kind || over) return;
    if (typed) { const now = follow(kind, seen); over = now.state === 'done' || now.state === 'failed'; if (now.state === 'done') remember(m, kind, true); return panel(now); }
    if (!atPrompt(seen)) return;
    clearTimeout(timer); seen = ''; typed = true;
    panel({ state: 'starting' }); send(`\x15${signIn(kind, again)}`); // Ctrl+U: nothing left on the line
  }
  ws.onopen = () => {
    $('termstate').textContent = ''; tell();
    setTimeout(() => term.write('', () => { replay = false; }), 1000);
    if (kind) timer = setTimeout(() => panel({ state: 'busy' }), 5000);
  };
  ws.onmessage = (e) => { term.write(new Uint8Array(e.data)); if (kind) { seen = (seen + out.decode(e.data, { stream: true })).slice(-20000); look(); } };
  ws.onclose = (e) => { clearTimeout(timer); $('termstate').textContent = e.reason || 'Disconnected. Close this and open it again.'; $('signin').hidden = true; $('term').classList.remove('folded'); };
  closeTerminal = () => {
    if (typed && !over) send('\x03'); // or it keeps waiting there
    clearTimeout(timer); ws.onclose = ws.onmessage = null; ws.close(); watch.disconnect(); term.dispose(); $('term').hidden = $('signin').hidden = true; $('term').classList.remove('folded'); $('page').inert = false; closeTerminal = null; showMachines().catch(() => {});
  };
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
  if (m) await openTerminal(m, to === 'github' ? 'github' : 'claude', to === 'terminal');
} catch (e) { $('page').hidden = false; $('err').textContent = e.message; }
