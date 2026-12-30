// Stands in for what the server uses at Cloudflare, so the very same code (server/src) runs on a computer of your own: D1 becomes one
// SQLite file, R2 a folder, and a Durable Object a plain object in memory with its few saved values in that same SQLite file.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

registerHooks({ resolve: (name, context, next) => (name === 'cloudflare:workers'
  ? { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true } : next(name, context)) });

globalThis.WebSocketRequestResponsePair ??= class {};
/** Refuses an upload that is longer or shorter than it said. */
globalThis.FixedLengthStream ??= class extends TransformStream {
  constructor(size) {
    let n = 0;
    super({
      transform(part, c) { n += part.byteLength; if (n > size) c.error(new Error('longer than announced')); else c.enqueue(part); },
      flush(c) { if (n !== size) c.error(new Error('shorter than announced')); },
    });
  }
};

/* ---- D1 ---- */

export function openDb(path, migrations) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON');
  db.exec('CREATE TABLE IF NOT EXISTS _done (name TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS _files (key TEXT PRIMARY KEY, size INTEGER NOT NULL, type TEXT); CREATE TABLE IF NOT EXISTS _kept (object TEXT, key TEXT, value TEXT NOT NULL, PRIMARY KEY (object, key))');
  const all = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  for (const file of readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort()) all(() => {
    if (db.prepare('SELECT 1 FROM _done WHERE name = ?').get(file)) return;
    db.exec(readFileSync(join(migrations, file), 'utf8'));
    db.prepare('INSERT INTO _done VALUES (?)').run(file);
  });
  const statement = (sql, values = []) => {
    // node:sqlite fills in ?1 only by name, and D1 also allows a mix
    const args = /\?\d/.test(sql) ? [Object.fromEntries(values.map((v, i) => [`?${i + 1}`, v]).filter(([k]) => new RegExp(`\\${k}(?!\\d)`).test(sql)))] : values;
    const run = () => { const s = db.prepare(sql); if (s.columns().length) return { results: s.all(...args), meta: { changes: 0 } }; return { results: [], meta: { changes: Number(s.run(...args).changes) } }; };
    return { bind: (...v) => statement(sql, v), run: async () => run(), all: async () => run(), first: async () => run().results[0] ?? null, now: run };
  };
  return { raw: db, prepare: (sql) => statement(sql), batch: async (list) => all(() => list.map((s) => s.now())) };
}

/* ---- R2 ---- */

/** Files are called after a hash of their key, so no key can ever point outside the folder. */
export function openFiles(db, dir) {
  const at = (key) => { const h = createHash('sha256').update(key).digest('hex'); return join(dir, h.slice(0, 2), h); };
  const tmp = join(dir, 'tmp');
  rmSync(tmp, { recursive: true, force: true }); // uploads that a crash cut off
  mkdirSync(tmp, { recursive: true });
  const get = async (key) => {
    const row = db.prepare('SELECT size, type FROM _files WHERE key = ?').get(key);
    if (!row) return null;
    let fd; try { fd = openSync(at(key)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    const read = () => createReadStream(null, { fd });
    return { size: Number(row.size), httpMetadata: { contentType: row.type }, get body() { return Readable.toWeb(read()); }, json: async () => JSON.parse(Buffer.concat(await read().toArray())) };
  };
  return {
    get,
    async put(key, value, { httpMetadata } = {}) {
      const part = join(tmp, randomUUID()), to = at(key);
      try {
        await pipeline(value instanceof ReadableStream ? Readable.fromWeb(value) : Readable.from([Buffer.from(value)]), createWriteStream(part, { mode: 0o600, flush: true }));
        const { size } = statSync(part);
        mkdirSync(join(to, '..'), { recursive: true });
        renameSync(part, to);
        if (process.platform !== 'win32') { const d = openSync(join(to, '..'), 'r'); fsyncSync(d); closeSync(d); }
        db.prepare('INSERT INTO _files VALUES (?1, ?2, ?3) ON CONFLICT DO UPDATE SET size = ?2, type = ?3').run({ '?1': key, '?2': size, '?3': httpMetadata?.contentType ?? null });
      } catch (e) { rmSync(part, { force: true }); throw e; }
    },
    async delete(keys) { for (const key of [keys].flat()) { db.prepare('DELETE FROM _files WHERE key = ?').run(key); rmSync(at(key), { force: true }); } },
    async list({ prefix }) { return { objects: db.prepare('SELECT key, size FROM _files WHERE substr(key, 1, length(?)) = ? ORDER BY key').all(prefix, prefix).map((r) => ({ key: r.key, size: Number(r.size) })), truncated: false }; },
  };
}

/* ---- Durable Objects ---- */

/** One Link per account, as in server/src/index.js, but its sockets come from the ws package. */
export function openLinks(db, Link, env) {
  const all = new Map(), timers = new Map();
  const make = (name) => {
    const sockets = new Map(); // socket -> device
    const alarm = (at) => {
      clearTimeout(timers.get(name));
      if (at !== null) timers.set(name, setTimeout(() => {
        db.prepare("DELETE FROM _kept WHERE object = ? AND key = 'alarm'").run(name);
        link.alarm().catch((e) => console.error('alarm', String(e)));
      }, Math.max(0, at - Date.now())).unref());
    };
    const put = (key, value) => db.prepare('INSERT INTO _kept VALUES (?1, ?2, ?3) ON CONFLICT DO UPDATE SET value = ?3').run({ '?1': name, '?2': key, '?3': JSON.stringify(value) });
    const read = (key) => { const r = db.prepare('SELECT value FROM _kept WHERE object = ? AND key = ?').get(name, key); return r && JSON.parse(r.value); };
    const link = new Link({
      setWebSocketAutoResponse() {},
      getWebSockets: (device) => [...sockets].filter(([, d]) => device === undefined || d === device).map(([ws]) => ws),
      getTags: (ws) => [sockets.get(ws)],
      storage: {
        get: async (key) => read(key), put: async (key, value) => { put(key, value); },
        deleteAll: async () => { db.prepare('DELETE FROM _kept WHERE object = ?').run(name); },
        setAlarm: async (at) => { put('alarm', at); alarm(at); }, deleteAlarm: async () => { alarm(null); },
      },
    }, env);
    if (read('alarm')) alarm(read('alarm'));
    const accept = (device) => (ws) => {
      const old = link.ctx.getWebSockets(device);
      sockets.set(ws, device);
      for (const o of old) o.close(4000, 'Opened again');
      ws.on('message', (data, binary) => { const text = binary ? null : String(data); if (text === 'ping') ws.send('pong'); else link.webSocketMessage(ws, text); });
      ws.on('close', () => { link.webSocketClose(ws); sockets.delete(ws); });
      ws.on('error', () => {}); // always followed by close
      link.announce();
    };
    link.fetch = (req) => ({ status: 101, accept: accept(req.headers.get('x-device')) });
    return link;
  };
  const getByName = (name) => { if (!all.has(name)) all.set(name, make(name)); return all.get(name); };
  for (const { object } of db.prepare("SELECT object FROM _kept WHERE key = 'alarm'").all()) getByName(object);
  return { getByName };
}

/** At most `limit` a minute for each key. */
export function openLimit(limit) {
  let seen = new Map();
  setInterval(() => { seen = new Map(); }, 60e3).unref();
  return { limit: async ({ key }) => { const n = (seen.get(key) ?? 0) + 1; seen.set(key, n); return { success: n <= limit }; } };
}
