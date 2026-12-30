// For ../check.mjs --own: this server with stand-ins for email, Google and Apple, and without what only an own server has.
// Arguments: port, data folder, then NAME:value settings.
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { start } from './server.mjs';

const [port, dir, ...settings] = process.argv.slice(2);
const EMAIL = { async send({ text }) { const at = join(dir, `${randomUUID()}.txt`); writeFileSync(at, text); console.log(`Text: ${at}`); } };
await start({ port: Number(port), host: 'localhost', data: dir, address: `http://localhost:${port}`,
  more: { OWN: '', EMAIL, MAIL_FROM: 'x@example.com', APNS_TOPIC: 'com.buildwithupdraft.ios', APNS_TEAM: 'TEAM', ...Object.fromEntries(settings.map((s) => [s.slice(0, s.indexOf(':')), s.slice(s.indexOf(':') + 1)])) } });
