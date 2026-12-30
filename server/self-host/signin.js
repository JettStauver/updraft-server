// Signing in on a machine, as far as the page can follow it in the terminal. The programs do it themselves: the page never sees a login,
// nor the code Claude's sign-in page gives. What a machine prints is never believed: a code must look like GitHub's, a link must be Claude's.

const LAST = 'Done, you can close this.';
const DONE = ` && echo "${LAST}"\r`;
/** Signed in already? Then that's all, unless `again`: Claude Code can count itself as signed in with a login that ran out. */
const CHECK = { claude: 'claude auth status', github: 'gh auth status --hostname github.com' };
export const signIn = (kind, again) => LOGIN[kind](again ? '' : `${CHECK[kind]} > /dev/null 2>&1 || `);
const LOGIN = {
  claude: (check) => `clear; { ${check}claude auth login --claudeai; }${DONE}`, // without Claude Code's setup questions
  // And a name for commits, with GitHub's address that keeps the real one private, unless there is one already.
  // No input, so gh asks nothing: it shows the code and waits.
  github: (check) => `clear; { ${check}gh auth login --hostname github.com --git-protocol https --scopes workflow --web < /dev/null; } && gh auth setup-git && { git config --global user.email || { git config --global user.name "$(gh api user --jq '.name // .login')"; git config --global user.email "$(gh api user --jq '"\\(.id)+\\(.login)@users.noreply.github.com"')"; }; }${DONE}`,
};
const CLAUDE = ['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com'];

const plain = (s) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<=>]*[ -/]*[@-~]|\x1b[()][0-9A-B]|\x1b[=>78]/g, '').replace(/\r/g, '');

/** At an empty prompt? Leftovers of answers to "where is the cursor" don't count as something typed. */
export const atPrompt = (raw) => /\$ (?:[\d;]*R)*$/.test(plain(raw));

/** Where the sign-in is, from everything printed since the command was typed: { state: 'starting' | 'waiting' | 'done' | 'failed', code, link } */
export function follow(kind, raw) {
  const cleared = raw.lastIndexOf('\x1b[2J'); // before it is only the command itself
  if (cleared < 0) return { state: 'starting' };
  const text = plain(raw.slice(cleared));
  if (text.split('\n').includes(LAST)) return { state: 'done' };
  if (atPrompt(text)) return { state: 'failed' };
  if (kind === 'github') { const code = /one-time code: ([0-9A-Z]{4}-[0-9A-Z]{4})\s/.exec(text)?.[1]; return code ? { state: 'waiting', code } : { state: 'starting' }; }
  for (const [found] of text.matchAll(/https:\/\/[\w.~:/?#@!$&'()*+,;=%[\]-]+(?=\s)/g)) {
    const u = URL.canParse(found) && new URL(found);
    if (u && CLAUDE.includes(u.host) && !u.username && u.pathname.includes('/oauth/')) return { state: 'waiting', link: u.href };
  }
  return { state: 'starting' };
}
