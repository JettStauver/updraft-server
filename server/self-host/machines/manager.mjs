// Runs machines: one real virtual machine (QEMU with KVM) for each. It listens only on a socket file that the server's container shares.
//
// What keeps a machine in, from the inside out:
//  1. The virtual machine itself: its own kernel, and no folder, key or socket of ours in it.
//  2. QEMU runs as a user of its own for every machine, with no rights and a filter on what it may ask the system (-sandbox).
//  3. Firewall rules for those users (firewall.nft, loaded before this starts): the internet, but no private address.
//  4. This container: no accounts, no database, no Docker, no network it shares with the server.
// With NO_VM (compose.yaml, no-vm) 1 and 2 are gone: Claude works in this container as a user without any rights, one workspace only.
import { spawn, execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as listen } from 'node:net';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';

const DATA = process.env.DATA ?? '/data', SOCKET = process.env.SOCKET ?? '/run/updraft/machines.sock', GUEST = process.env.GUEST ?? '/guest';
const whole = (name, or, min, most) => { const n = Number(process.env[name] || or); if (!Number.isInteger(n) || n < min || n > most) throw new Error(`${name} has to be a whole number from ${min} to ${most}`); return n; };
const MAX = whole('MACHINES_MAX', 100, 1, 100), CPUS = whole('MACHINE_CPUS', 2, 1, 64), MEMORY = whole('MACHINE_MEMORY', Math.min(8192, Math.max(4096, Math.round(totalmem() / 2 ** 21))), 512, 1e6), DISK = whole('MACHINE_DISK', 20, 5, 2000);
const FIRST_UID = 20000; // as in firewall.nft
const DIRECT = process.env.NO_VM === '1', HOME = '/home/agent', AGENT = { uid: FIRST_UID, gid: FIRST_UID };
const KEEP_SCREEN = 200e3; // bytes of output shown again to who opens the terminal

/** How many more machines fit now. Memory: what the computer has free, less what running machines were promised but don't use yet, less a
 *  reserve for everything else on it. Disk: the same, for all machines, on or off. Measured every time: other programs come and go. */
const GB = 1024;
function room() {
  if (DIRECT) return { start: Number(![...all.values()].some((m) => m.child)), make: Number(!all.size) };
  const mem = Object.fromEntries(readFileSync('/proc/meminfo', 'utf8').split('\n').map((l) => l.split(/:\s+/)).filter((x) => x[1]).map(([k, v]) => [k, parseInt(v) / 1024]));
  const using = (m) => { try { return Number(readFileSync(`/proc/${m.child.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1]) / 1024; } catch { return 0; } };
  const promised = [...all.values()].filter((m) => m.child).reduce((n, m) => n + Math.max(0, MEMORY - using(m)), 0);
  const memory = mem.MemAvailable - promised - Math.max(2 * GB, mem.MemTotal / 10);
  const fs = statfsSync(DATA), grow = [...all.values()].reduce((n, m) => n + Math.max(0, DISK * GB - used(m) / 1048576), 0);
  const disk = fs.bavail * fs.bsize / 1048576 - grow - 10 * GB;
  return { start: Math.max(0, Math.floor(memory / MEMORY)), make: Math.max(0, Math.min(MAX - all.size, Math.floor(disk / (DISK * GB)))) };
}
const used = (m) => { if (DIRECT) return measure(m); try { return statSync(join(m.dir, 'disk.qcow2')).blocks * 512; } catch { return 0; } };

/** What the workspace's files take. Counting takes a while, so this is the last count, and a new one starts when that is old. */
function measure(m) {
  if (!(Date.now() - m.counted < 60e3)) { m.counted = Date.now(); execFile('du', ['-sk', HOME], { ...AGENT, timeout: 50e3 }, (e, out) => { m.bytes = parseInt(out) * 1024 || m.bytes; }); }
  return m.bytes ?? 0;
}
/** Every process of Claude's user, except this service. */
const signal = (...args) => { try { execFileSync(args[0], args.slice(1), { ...AGENT, stdio: 'ignore' }); } catch { /* nothing left, or it was itself one of them */ } };
const endAll = () => { signal('kill', '-KILL', '--', '-1'); signal('kill', '-KILL', '--', '-1'); };
const emptyHome = () => { for (const f of readdirSync(HOME)) rmSync(join(HOME, f), { recursive: true, force: true }); };

const kvm = existsSync('/dev/kvm') ? statSync('/dev/kvm').gid : null;
const problem = process.arch !== 'x64' ? 'Machines only work on computers with an Intel or AMD processor for now.' : !DIRECT && kvm === null ? 'This computer can’t run virtual machines: /dev/kvm is missing. Turn on virtualization, or put no-vm instead of machines in COMPOSE_PROFILES to do without (see README.md).' : null;

const OWNER = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, ID = /^[0-9a-f]{12}$/;
/** Not in the machine's own folder: QEMU can write there, and what a record says is believed. */
const recordOf = (id) => join(DATA, 'records', `${id}.json`);
/** id -> { id, owner, name, uid, base, on, dir, child, console, control, screen, size, viewers, stopping } */
const all = new Map();
const keep = (m) => { const { id, owner, name, uid, base, on } = m, at = recordOf(id); writeFileSync(`${at}.tmp`, JSON.stringify({ id, owner, name, uid, base, on }), { mode: 0o600 }); renameSync(`${at}.tmp`, at); };
class Fail extends Error { constructor(status, message) { super(message); this.status = status; } }

/** The system every new machine starts from. Machines only store what they changed, so the version each began with has to stay. */
function currentBase() {
  const base = readFileSync(join(GUEST, 'id'), 'utf8').trim(), to = join(DATA, 'bases', base);
  if (!existsSync(to)) {
    const tmp = `${to}.tmp`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true, mode: 0o755 });
    for (const f of ['disk.qcow2', 'vmlinuz', 'initrd.img']) { copyFileSync(join(GUEST, f), join(tmp, f)); chmodSync(join(tmp, f), 0o444); }
    renameSync(tmp, to);
  }
  return base;
}
function dropOldBases() {
  const used = new Set([...all.values()].map((m) => m.base));
  for (const b of readdirSync(join(DATA, 'bases'))) if (b !== base && !used.has(b)) rmSync(join(DATA, 'bases', b), { recursive: true, force: true });
}

const FULL = `The server has too little memory free for another machine right now: each needs ${MEMORY} MB. Turn one off, or try again later.`;
function create(owner, name, token) {
  if (DIRECT && all.size) throw new Fail(409, 'Without virtual machines this server has room for one workspace, and there is one already.');
  if (all.size >= MAX) throw new Fail(409, `This server is set to at most ${MAX} machines. Delete one first, or raise MACHINES_MAX in its settings.`);
  const fits = room();
  if (!fits.make) throw new Fail(409, `The server has no disk space for another machine: each can grow to ${DISK} GB. Delete one you no longer use.`);
  if (!fits.start) throw new Fail(409, FULL);
  const taken = new Set([...all.values()].map((m) => m.uid));
  let uid = FIRST_UID; while (taken.has(uid)) uid++;
  const id = randomBytes(6).toString('hex'), dir = join(DATA, 'machines', id);
  const m = { id, owner, name, uid, base, on: true, dir };
  mkdirSync(dir, { mode: 0o700 });
  try {
    if (DIRECT) { endAll(); emptyHome(); execFileSync('cp', ['-a', '/usr/share/updraft-home/.', HOME]); }
    else execFileSync('qemu-img', ['create', '-q', '-f', 'qcow2', '-F', 'qcow2', '-b', join(DATA, 'bases', base, 'disk.qcow2'), join(dir, 'disk.qcow2'), `${DISK}G`]);
    if (!DIRECT) chmodSync(join(dir, 'disk.qcow2'), 0o600);
    writeFileSync(join(dir, 'token'), token, { mode: 0o400 }); // its sign-in to its own account. A file: the command line can be read by other machines' QEMU
    for (const f of [...(DIRECT ? [] : ['disk.qcow2']), 'token', '']) chownSync(join(dir, f), uid, uid);
    keep(m);
  } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
  all.set(id, m);
  return m;
}

function boot(m) {
  if (m.child) return;
  const at = (f) => join(m.dir, f), from = join(DATA, 'bases', m.base);
  for (const f of ['console', 'control', 'qmp']) rmSync(at(f), { force: true });
  const child = DIRECT ? spawn('nice', ['-n', '10', 'updraft-direct'], { cwd: HOME, ...AGENT, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH, LANG: 'C.UTF-8', UPDRAFT_MACHINE: at('token') } }) : spawn('nice', ['-n', '10', 'qemu-system-x86_64', // whatever else runs on this computer goes first
    '-name', m.id, '-machine', 'q35,accel=kvm,usb=off,vmport=off', '-cpu', 'host', '-smp', String(CPUS), '-m', String(MEMORY),
    '-nodefaults', '-no-user-config', '-display', 'none', '-no-reboot', '-sandbox', 'on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny',
    '-kernel', join(from, 'vmlinuz'), '-initrd', join(from, 'initrd.img'), '-append', `root=/dev/vda rw console=hvc0 quiet loglevel=3 systemd.show_status=false systemd.hostname=machine-${m.id.slice(0, 4)}`,
    '-drive', 'file=disk.qcow2,if=virtio,format=qcow2,discard=unmap,cache=writeback', '-device', 'virtio-rng-pci',
    '-netdev', 'user,id=net,ipv6=off', '-device', 'virtio-net-pci,netdev=net,romfile=',
    '-device', 'virtio-serial-pci', '-chardev', 'socket,id=console,path=console,server=on,wait=off', '-device', 'virtconsole,chardev=console',
    '-chardev', 'socket,id=control,path=control,server=on,wait=off', '-device', 'virtserialport,chardev=control,name=updraft.size',
    '-qmp', 'unix:qmp,server=on,wait=off', '-fw_cfg', 'name=opt/updraft/token,file=token',
  ], { cwd: m.dir, uid: m.uid, gid: kvm, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, HOME: '/nonexistent' } });
  Object.assign(m, { child, screen: Buffer.alloc(0), viewers: new Set(), stopping: false, console: null, control: null });
  let said = '';
  child.stderr.setEncoding('utf8').on('data', (d) => { said = (said + d).slice(-2000); });
  child.on('error', (e) => { said = e.message; });
  child.on(DIRECT ? 'exit' : 'close', (code, signal) => {
    if (DIRECT) endAll();
    if (code) console.error(`machine ${m.id} stopped with ${code}: ${said.trim()}`);
    else console.log(`machine ${m.id} is off${signal ? ` (${signal})` : ''}`);
    for (const v of m.viewers) v.destroy();
    m.console?.destroy(); m.control?.destroy();
    Object.assign(m, { child: null, console: null, control: null, stopping: false, screen: null });
    m.stopped?.();
    if (!leaving && all.has(m.id)) { m.on = false; keep(m); } // also when it was shut down from the inside
  });
  if (DIRECT) { m.console = child.stdin.on('error', () => {}); child.stdout.on('data', (d) => show(m, d)); return; }
  watch(m, child, 'console');
  watch(m, child, 'control');
}
/** A machine's own sockets. QEMU makes them in a folder it can write to, so a link to somewhere else is not followed. */
const dial = (m, file) => { const at = join(m.dir, file); return connect(existsSync(at) && !lstatSync(at).isSocket() ? '/nonexistent' : at); };
/** What was printed before, without the questions programs asked the terminal then ("where is the cursor?"): the answer would be typed at the prompt. */
const replay = (screen) => Buffer.from(screen.toString('latin1').replace(/\x1b\[[?>=]?[\d;]*[cn]|\x1b\[>[\d;]*q|\x1b\[\??[\d;]*\$p|\x1bP[$+]q[^\x1b]*\x1b\\|\x1b\](?:4;\d+|1[0-2]);\?(?:\x07|\x1b\\)/g, ''), 'latin1');
const ANSWER = /^(?:\x1b\[[?>]?[\d;]*(?:[Rcn]|\$y)|\x1b\](?:4|1[0-2]);[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;
function show(m, d) {
  if (!m.child) return;
  m.screen = Buffer.concat([m.screen, d]).subarray(-KEEP_SCREEN);
  for (const v of m.viewers) if (v.writableLength > 4e6) v.destroy(); else v.write(d); // one that can't keep up doesn't hold up the machine
}
/** The machine's screen has one listener, us, for as long as it runs; any number of terminals watch along. The other line is for the size
 *  of the terminal: the machine asks for it once it is ready to hear it (guest/updraft-size). */
function watch(m, child, file, tries = 0) {
  const line = dial(m, file);
  line.on('connect', () => { m[file] = line; });
  line.on('data', (d) => {
    if (file === 'control') return void (m.size && line.write(m.size));
    show(m, d);
  });
  line.on('error', () => { if (m.child === child && !m[file] && tries < 100) setTimeout(() => watch(m, child, file, tries + 1), 100); });
}

const tellQemu = (m, text) => new Promise((ok) => { const s = dial(m, 'qmp'); s.on('connect', () => s.end(text, ok)).on('error', ok).setTimeout(3e3, () => { s.destroy(); ok(); }).resume(); });
/** Like pressing the power button; pulled from the wall if that takes too long. */
function halt(m, patience = 40e3) {
  if (!m.child) return Promise.resolve();
  const gone = new Promise((ok) => { const before = m.stopped; m.stopped = () => { m.stopped = null; before?.(); ok(); }; });
  if (!m.stopping) {
    m.stopping = true;
    const { child } = m;
    if (DIRECT) { signal('pkill', '-TERM', '-u', String(FIRST_UID), '-x', 'updraft|claude'); setTimeout(() => { if (m.child === child) child.kill('SIGKILL'); }, 3e3); return gone; }
    tellQemu(m, '{"execute":"qmp_capabilities"}\n{"execute":"system_powerdown"}\n');
    setTimeout(() => { if (m.child === child) child.kill('SIGKILL'); }, patience).unref();
  }
  return gone;
}
async function drop(m) {
  all.delete(m.id); // first, so its end isn't written down
  if (m.child) { const gone = new Promise((ok) => { const before = m.stopped; m.stopped = () => { before?.(); ok(); }; }); m.child.kill('SIGKILL'); await gone; }
  if (DIRECT) { endAll(); emptyHome(); }
  rmSync(m.dir, { recursive: true, force: true });
  rmSync(recordOf(m.id), { force: true });
  dropOldBases();
}

const shown = (m) => ({ id: m.id, name: m.name, state: m.child ? (m.stopping ? 'stopping' : 'on') : 'off', used: used(m) });
const read = async (req) => { let t = ''; for await (const d of req) { t += d; if (t.length > 10e3) throw new Fail(413, 'Too big'); } try { return JSON.parse(t) ?? {}; } catch { throw new Fail(400, 'Bad request'); } };
/** Every path starts with the owner, who the server vouches for: someone else's machine simply isn't there. */
function find(url) {
  const [, owner, id, act = ''] = url.split('/');
  if (!OWNER.test(owner)) throw new Fail(400, 'Bad request');
  const m = id === undefined ? null : ID.test(id) && all.get(id);
  if (id !== undefined && m?.owner !== owner) throw new Fail(404, 'This machine no longer exists.');
  return { owner, m, act };
}
async function handle(req) {
  const { owner, m, act } = find(req.url), at = `${req.method} ${act}`;
  if (!m) {
    if (at === 'POST ') { if (problem) throw new Fail(409, problem); const b = await read(req); if (!/^[\w-]{43}$/.test(b.token)) throw new Fail(400, 'Bad request'); const made = create(owner, String(b.name).slice(0, 40), b.token); boot(made); return shown(made); }
    if (at === 'GET ') return { machines: [...all.values()].filter((x) => x.owner === owner).map(shown), room: problem ? { start: 0, make: 0 } : room(), problem, direct: DIRECT, size: DIRECT ? { cpus: cpus().length, memory: Math.round(totalmem() / 2 ** 20), disk: Math.floor(statfsSync(DATA).blocks * statfsSync(DATA).bsize / 1e9) } : { cpus: CPUS, memory: MEMORY, disk: DISK } };
  } else {
    if (at === 'POST start') { if (problem) throw new Fail(409, problem); if (m.stopping) throw new Fail(409, 'It is still shutting down. Try again in a moment.'); if (!m.child && !room().start) throw new Fail(409, FULL); m.on = true; keep(m); boot(m); return {}; }
    if (at === 'POST stop') { halt(m); return {}; }
    if (at === 'DELETE ') { await drop(m); return {}; }
    if (at === 'POST size') {
      const { cols, rows } = await read(req);
      if (![cols, rows].every((n) => Number.isInteger(n) && n > 0 && n < 1000)) throw new Fail(400, 'Bad request');
      m.size = `${cols} ${rows}\n`;
      if (DIRECT) execFile('sh', ['-c', 'stty -F "$(cat /tmp/updraft-tty)" cols "$1" rows "$2"', 'sh', String(cols), String(rows)], { ...AGENT, timeout: 3e3 }, () => {}); // as that user: the file is theirs
      m.control?.write(m.size);
      return {};
    }
  }
  throw new Fail(404, 'Not found');
}

let leaving = false;
for (const [d, mode] of [['bases', 0o711], ['machines', 0o711], ['records', 0o700]]) mkdirSync(join(DATA, d), { recursive: true, mode });
const base = problem || DIRECT ? '' : currentBase();
for (const id of readdirSync(join(DATA, 'records')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))) {
  try { all.set(id, { ...JSON.parse(readFileSync(recordOf(id), 'utf8')), dir: join(DATA, 'machines', id) }); } catch (e) { console.error(`machine ${id} can't be read and is left alone: ${e.message}`); }
}
if (!problem) dropOldBases();

const server = createServer(async (req, res) => {
  let status = 200, out;
  try { out = await handle(req); } catch (e) { status = e.status ?? 500; out = { error: e.status ? e.message : 'The machines service had a problem. Its log says more.' }; if (!e.status) console.error(e.stack); }
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
});
server.on('upgrade', (req, socket) => {
  socket.on('error', () => socket.destroy());
  try {
    const { m, act } = find(req.url);
    if (!m?.child || act !== 'console') throw new Fail(409, 'off');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: console\r\n\r\n');
    socket.write(replay(m.screen));
    m.viewers.add(socket);
    // Every terminal answers a question from the machine: only the newest one's answer goes back.
    socket.on('data', (d) => { if (!ANSWER.test(d.toString('latin1')) || [...m.viewers].at(-1) === socket) m.console?.write(d); }).on('close', () => m.viewers.delete(socket));
  } catch (e) { socket.end(`HTTP/1.1 ${e.status ?? 500} No\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`); }
});
mkdirSync(join(SOCKET, '..'), { recursive: true });
chownSync(join(SOCKET, '..'), 1000, 1000); // the server puts home.sock there
// The only thing nearby a machine can reach (firewall.nft): 10.0.2.2:8787 inside a machine is this, and it ends at the server's door for machines.
listen((s) => { const on = connect(join(SOCKET, '../home.sock')); s.pipe(on).pipe(s); for (const [a, b] of [[s, on], [on, s]]) a.on('error', () => b.destroy()).on('close', () => b.destroy()); }).listen(8787, DIRECT ? '10.0.2.2' : '127.0.0.1'); // start.sh gives this container that address
rmSync(SOCKET, { force: true });
server.listen(SOCKET, () => {
  chownSync(SOCKET, 1000, 1000); // the server's user
  chmodSync(SOCKET, 0o600);
  console.log(problem ?? `machines ready: ${all.size}, room to start ${room().start} more`);
  if (!problem) for (const m of all.values()) if (m.on) { if (room().start) boot(m); else { m.on = false; keep(m); } }
});
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, async () => { leaving = true; server.close(); await Promise.all([...all.values()].map((m) => halt(m))); process.exit(0); });
