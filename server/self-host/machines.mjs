// The server's side of the machines service (machines/manager.mjs): it lives in a container of its own, and the only way between the
// two is a socket file. No network, so a machine that breaks out finds nothing to talk to.
import { request } from 'node:http';
import { fail } from '../src/util.js';

export function openMachines(socketPath) {
  const call = (method, path, body) => new Promise((ok, no) => {
    const text = body ? JSON.stringify(body) : '';
    const req = request({ socketPath, method, path, timeout: 60e3, headers: { 'content-length': Buffer.byteLength(text) } }, (res) => {
      let t = '';
      res.setEncoding('utf8').on('data', (d) => (t += d)).on('end', () => { try { const v = JSON.parse(t); if (res.statusCode < 300) ok(v); else fail(res.statusCode, v.error); } catch (e) { no(e); } }).on('error', no);
    });
    req.on('timeout', () => req.destroy(new Error('timed out'))).on('error', (e) => { console.error('machines', e.message); try { fail(503, 'The machines service isn’t running. Look at its log with: docker compose logs machines'); } catch (f) { no(f); } }).end(text);
  });
  return {
    call,
    async dropAll(owner) { for (const m of (await call('GET', `/${owner}`)).machines) await call('DELETE', `/${owner}/${m.id}`); },
    /** Joins a browser's socket to a machine's screen and keyboard. Text messages are { cols, rows }, the rest is typing. */
    terminal(ws, owner, id) {
      const req = request({ socketPath, path: `/${owner}/${id}/console`, headers: { connection: 'upgrade', upgrade: 'console' } });
      let line; const early = [];
      req.on('upgrade', (_, socket, head) => {
        line = socket;
        if (head.length) ws.send(head);
        for (const d of early) line.write(d);
        line.on('data', (d) => { ws.send(d); if (ws.bufferedAmount > 1e6) { line.pause(); const t = setInterval(() => { if (ws.bufferedAmount < 1e5 || ws.readyState !== 1) { clearInterval(t); line.resume(); } }, 50); } });
        line.on('close', () => ws.close(4002, 'The machine stopped')).on('error', () => line.destroy());
      });
      req.on('response', (res) => { res.resume(); ws.close(4002, 'The machine is off'); }).on('error', () => ws.close(4002, 'The machine is off')).end();
      ws.on('message', (data, binary) => {
        if (binary) return void (line ? line.write(data) : early.length < 100 && early.push(data));
        let s; try { s = JSON.parse(data); } catch { return; }
        call('POST', `/${owner}/${id}/size`, { cols: s?.cols, rows: s?.rows }).catch(() => {});
      });
      ws.on('close', () => (line ? line.destroy() : req.destroy())).on('error', () => {});
    },
  };
}
