// node server/self-host/signin.check.mjs
import assert from 'node:assert/strict';
import { signIn, atPrompt, follow } from './signin.js';

const CLEAR = '\x1b[H\x1b[2J\x1b[3J', PROMPT = '\x1b[?2004h\x1b]0;me@box: ~\x07me@box:~$ ', echo = (k) => signIn(k).replace('\r', '\r\n');
assert(atPrompt(PROMPT)); assert(atPrompt(`${PROMPT};204R;204R51;204R`)); assert(!atPrompt(`${PROMPT}ls`)); assert(!atPrompt('Paste code here if prompted > '));

const gh = `${echo('github')}${CLEAR}\r\n\x1b[0;33m!\x1b[0m First copy your one-time code: \x1b[0;1;39m8F3A-C01D\x1b[0m\r\nOpen this URL to continue in your web browser: https://github.com/login/device\r\n`;
assert.deepEqual(follow('github', echo('github')), { state: 'starting' }); // the command itself names the last line
assert.deepEqual(follow('github', gh), { state: 'waiting', code: '8F3A-C01D' });
assert.deepEqual(follow('github', `${gh}Logged in as me\r\nDone, you can close this.\r\n${PROMPT}`), { state: 'done' });
assert.deepEqual(follow('github', `${gh}failed to authenticate\r\n${PROMPT}`), { state: 'failed' });
assert.deepEqual(follow('github', `${CLEAR}one-time code: <b>-HACK\r\n`), { state: 'starting' });

const claude = (url) => follow('claude', `${echo('claude')}${CLEAR}Opening browser to sign in…\r\nIf the browser didn't open, visit: ${url}`);
assert.equal(claude('https://claude.com/cai/oauth/authorize?code=true&state=a_b-c\r\n\r\nPaste code here if prompted > ').link, 'https://claude.com/cai/oauth/authorize?code=true&state=a_b-c');
assert.deepEqual(claude('https://claude.com/cai/oauth/authorize?code=tr'), { state: 'starting' }); // not all of it yet
for (const bad of ['https://claude.com.evil.io/oauth/a', 'https://claude.ai@evil.io/oauth/a', 'http://claude.ai/oauth/a', 'https://evil.io/claude.ai/oauth/a', 'https://x@claude.ai/oauth/a'])
  assert.deepEqual(claude(`${bad}\r\n`), { state: 'starting' }, bad);
console.log('signin ok');
