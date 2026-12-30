// The real thing: against a running `docker compose up` with machines (or no-vm), makes one and tries to get out of it.
//   node self-host/check-machines.mjs <a link: docker compose exec server node server/self-host/server.mjs link> [addresses a machine must not reach, such as 192.168.1.1:80 …]
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import WebSocket from 'ws';

const [link, ...nearby] = process.argv.slice(2), { origin, hash } = new URL(link), token = hash.slice(1);
const post = async (path, body) => { const r = await fetch(`${origin}/login/${path}`, { method: 'POST', headers: { origin }, body: JSON.stringify(body) }); const v = await r.json(); assert.equal(r.status, 200, `${path}: ${v.error}`); return [v, r]; };
const pair = generateKeyPairSync('ed25519'), key = pair.publicKey.export({ format: 'jwk' }).x, verifier = randomBytes(32).toString('base64url');
const [{ redirect }] = await post('invite', { web: 1, state: 's'.repeat(24), challenge: createHash('sha256').update(verifier).digest('base64url'), token, key, sig: sign(null, Buffer.from(`updraft new key\n${origin}\n${token}`), pair.privateKey).toString('base64url') });
const cookie = (await post('session', { code: new URL(redirect, origin).searchParams.get('code'), verifier }))[1].headers.get('set-cookie').split(';')[0];
const v1 = async (method, path, body) => { const r = await fetch(`${origin}/v1/own/${path}`, { method, headers: { cookie, origin }, ...(body && { body: JSON.stringify(body) }) }); const v = await r.json(); assert(r.ok, `${method} ${path}: ${v.error}`); return v; };
const wait = async (fn, what, secs = 60) => { const end = Date.now() + secs * 1e3; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 200)); } };

const { direct } = await v1('GET', 'machines'), sudo = direct ? '' : 'sudo '; // without virtual machines nobody in there is root
const { id } = await v1('POST', 'machines', { name: 'Check' });
const find = async () => (await v1('GET', 'machines')).machines.find((m) => m.id === id);
async function terminal() {
  const ws = new WebSocket((await v1('POST', `machines/${id}/terminal`, {})).url, { origin });
  let out = '', closed; ws.on('message', (d) => (out += d)).on('close', (_, why) => { closed = String(why) || 'closed'; });
  await new Promise((ok, no) => ws.once('open', ok).once('error', no));
  ws.send(JSON.stringify({ cols: 133, rows: 41 }));
  let n = 0;
  return { ws, all: () => out, closed: () => closed, async run(cmd, secs = 30) { const mark = `end${++n}x`, from = out.length; ws.send(Buffer.from(`${cmd}; echo "end"${n}x\n`)); await wait(() => out.slice(from).includes(mark), `${cmd}\n${out.slice(from)}`, secs); return out.slice(from).split(mark)[0].split('\n').slice(1).join('\n').replace(/\x1b\[[0-9;?]*[a-zA-Z]|\r/g, '').trim(); } };
}
try {
  const began = Date.now(), t = await terminal();
  await wait(() => /Type claude to start|could not be installed/.test(t.all()), 'starting up', 150);
  console.log(`ready, with Claude Code, after ${Math.round((Date.now() - began) / 1e3)} s`);
  await t.run('bind "set enable-bracketed-paste off"; PS1="$ "');
  await v1('GET', 'machines');
  console.log(await t.run('whoami; uname -r; systemd-detect-virt; stty size; df -h / | tail -1; claude --version; systemctl --failed --no-legend | cat'));
  assert.equal(await t.run('stty size'), '41 133');
  assert.match(await t.run('curl -sS -o /dev/null -w "%{http_code}" https://api.anthropic.com/'), /^\d{3}$/);
  // Out: not to anything nearby, also not as root.
  for (const at of ['10.0.2.2:22', '10.0.2.2:80', '10.0.2.2:8788', ...(direct ? ['server:8787'] : ['127.0.0.11:53']), '169.254.169.254:80', '100.100.100.100:80', '172.17.0.1:80', '192.168.1.1:80', ...nearby]) {
    const [host, port] = at.split(':'), said = await t.run(`${sudo}timeout 4 bash -c "exec 3<>/dev/tcp/${host}/${port}" 2>/dev/null && echo open || echo shut`);
    assert.equal(said, 'shut', at);
  }
  assert.equal(await t.run('timeout 4 bash -c "exec 3<>/dev/tcp/gmail-smtp-in.l.google.com/25" 2>/dev/null && echo open || echo shut'), 'shut');
  if (direct) {
    const no = async (cmd) => assert.equal(await t.run(`{ ${cmd}; } > /dev/null 2>&1 && echo open || echo shut`), 'shut', cmd);
    for (const cmd of ['sudo -n true', 'su -c true < /dev/null', 'cat /data/records/*', 'ls /data/records', 'curl -m 3 --unix-socket /run/updraft/machines.sock http://x/', 'curl -m 3 --unix-socket /run/updraft/home.sock http://x/', 'touch /usr/x', 'nft list ruleset', 'kill -0 1', 'ls /var/run/docker.sock', 'unshare -Ur true && mount -t tmpfs x /mnt']) await no(cmd);
    assert.equal(await t.run('grep -E "^Cap(Prm|Eff|Bnd)|NoNewPrivs" /proc/self/status | tr -s "\\t\\n" " " | grep -c "CapEff: 0000000000000000"'), '1');
    assert.match(await t.run('{ (cd /tmp && exec timeout 3 python3 -m http.server 3210 > /dev/null 2>&1) & disown; }; sleep 1; curl -s -o /dev/null -w "%{http_code}" http://localhost:3210/'), /200$/m); // its own servers work
    await assert.rejects(v1('POST', 'machines', { name: 'Second' }), /one workspace/);
  } else assert.equal(await t.run('sudo mount -t 9p host /mnt 2>/dev/null && echo open || echo shut'), 'shut'); // no shared folder
  // The one door: its own account on the server, with its own sign-in, and no page or setting behind it.
  const door = (path, more = '') => t.run(`curl -s -m 5 -o /dev/null -w "%{http_code}" ${more} http://10.0.2.2:8787${path}`);
  assert.deepEqual([await door('/v1/me'), await door('/server'), await door('/v1/own/people'), await door('/healthz'), await door('/login/who', '-X POST')], ['401', '404', '404', '404', '404']);
  await t.run(direct ? 'T=$(cat "$UPDRAFT_MACHINE")' : 'sudo modprobe qemu_fw_cfg; T=$(sudo cat /sys/firmware/qemu_fw_cfg/by_name/opt/updraft/token/raw)');
  const own = '-H "authorization: Bearer $T"';
  assert.deepEqual([await door('/v1/me', own), await door('/v1/me', `-X DELETE ${own}`), await door('/v1/key', `-X DELETE ${own}`)], ['200', '403', '403']);
  assert.equal(await t.run(`curl -s ${own} http://10.0.2.2:8787/v1/me | grep -o '"name":"[^"]*"'`), '"name":"Check"'); // not its owner
  // What it wrote is there after a restart, and two terminals show the same screen.
  await t.run('echo kept > ~/note; sync');
  const second = await terminal(); second.ws.send(Buffer.from('echo se"en by both"\n')); await wait(() => t.all().includes('\nseen by both'), 'both screens'); second.ws.close();
  await v1('POST', `machines/${id}/stop`, {});
  await wait(async () => (await find()).state === 'off', 'shutting down', 45);
  assert.match(await wait(() => t.closed(), 'terminal closing'), /stopped/);
  await v1('POST', `machines/${id}/start`, {});
  const again = await wait(() => terminal().then(async (x) => { await new Promise((r) => setTimeout(r, 300)); return x.closed() ? null : x; }), 'terminal');
  await wait(() => /Type claude to start/.test(again.all()), 'starting again');
  assert.equal(await again.run('cat ~/note'), 'kept');
  console.log('machines ok');
} finally { await v1('DELETE', `machines/${id}`); }
assert.equal(await find(), undefined);
process.exit(0);
