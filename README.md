<p align="center"><img src="server/self-host/art/banner.webp" alt="Updraft on your own server. Sync your chats through it, and let Claude work there while your computer is off."></p>

<p align="center">
  <a href="https://buildwithupdraft.com/self-host"><b>Step-by-step guide</b></a> &nbsp;·&nbsp;
  <a href="https://buildwithupdraft.com"><b>Get the app</b></a> &nbsp;·&nbsp;
  <a href="#start"><b>Start</b></a> &nbsp;·&nbsp;
  <a href="#workspace"><b>Workspace</b></a> &nbsp;·&nbsp;
  <a href="#a-vps-without-virtual-machines"><b>Without a VM</b></a> &nbsp;·&nbsp;
  <a href="#how-it-is-kept-safe"><b>Security</b></a>
</p>

This is Updraft's server, to run yourself: sign-in and sync for the [Updraft](https://buildwithupdraft.com) apps, the web app, and a Linux workspace where Claude keeps working while your own computer is off.

<p align="center"><img src="server/self-host/art/how.webp" alt="Your devices reach your server over HTTPS. On that computer run two separate parts: the server, with sign-in, encrypted sync and invites, and the workspace, with Linux, Claude Code and your projects."></p>

> [!NOTE]
> **This is a beta.** Expect changes and rough edges, keep backups, and update often. Tested so far on one Intel PC with Docker; the domain, Cloudflare Tunnel and Tailscale setups are new. Found a security problem? Please don't open a public issue: use *Report a vulnerability* under Security in this repo.

## What you need
- A Linux computer or VPS that stays on, with Docker and Docker Compose 2.
- An address with HTTPS: a domain, a Cloudflare Tunnel or Tailscale.
- For the workspace: an Intel or AMD processor, and `/dev/kvm` for virtual machines. Many VPSs don't offer it; `ls /dev/kvm` tells. There is [a setting to do without](#a-vps-without-virtual-machines). Count on 4 GB of memory for each person whose Claude works there, 8 GB if they run several chats at once.

## Start
```sh
git clone https://github.com/JettStauver/updraft-server
cd updraft-server/server/self-host
cp .env.example .env     # then put your address in it
docker compose up -d --build
docker compose logs server
```
The log has a link. Open it to make your account and get your sign-in key. The link works once, for a day; restarting the server makes a new one.
Then in the Updraft app: Account and sync, My own server, and enter the address.

## Addresses
| You have | In `.env` | And |
|---|---|---|
| A domain that points at this server | `ADDRESS=https://updraft.example.com`<br>`COMPOSE_PROFILES=https` | Open ports 80 and 443. Certificates come and renew by themselves |
| A Cloudflare Tunnel | `ADDRESS=https://updraft.example.com`<br>`COMPOSE_PROFILES=tunnel`<br>`TUNNEL_TOKEN=…` | In the tunnel, send that hostname to `http://server:8787`. No open ports needed |
| Tailscale | `ADDRESS=https://<computer>.<tailnet>.ts.net`<br>`COMPOSE_PROFILES=` | On this computer: `sudo tailscale serve --bg 8787`. Only your own Tailscale devices can open it |
| Your own proxy | `ADDRESS=https://updraft.example.com`<br>`COMPOSE_PROFILES=` | Send it to `127.0.0.1:8787`, keep the `Host` header, and add the visitor's address to the end of `X-Forwarded-For` |

For the workspace, add one of these to `COMPOSE_PROFILES`:

| | Claude works in | Needs |
|---|---|---|
| `machines` | A virtual machine, the safest. More people can have one | `/dev/kvm` |
| `no-vm` | A locked-down container, [without a virtual machine](#a-vps-without-virtual-machines). One person | Any Intel or AMD VPS |

Such as `COMPOSE_PROFILES=https,machines`. After changing `.env`: `docker compose up -d`.
Plain `http://` is refused, except for `http://localhost`: browsers only allow sign-in keys and passkeys over HTTPS.
Don't put Cloudflare Access or another sign-in page in front of it: the apps can't get past that.

## Workspace
Each machine is a virtual machine with its own Linux, disk, Claude Code and Updraft (without a window). Your Updraft makes one for all your projects by itself, controls it like another computer, and chats there keep going while yours is off.

1. **Connect it once.** On the server's page choose *Connect Updraft* and paste the link in the app, under *Account and sync*, *Your server for Claude*. Updraft restarts once.
2. **Sign in once.** Choose *Sign in to Claude*, and *Sign in to GitHub* if Claude has to push or open private projects.
3. **Pick your server at *Runs on***, for a new chat or at the top of one you have. *Move it here* brings everything back.

<p align="center"><img src="server/self-host/art/signin.webp" width="760" alt="The screen for signing in to GitHub: a code to copy and a button that opens GitHub."></p>

<details>
<summary><b>Your Claude and GitHub logins</b></summary>

- **Claude**: Claude Code is installed from Anthropic, unchanged, the first time a machine is opened. Once for each machine, choose *Sign in to Claude* and sign in there with your own Claude account. The login is stored by Claude Code on that machine's disk only; Updraft never asks for it or stores it. Don't share a machine or a Claude account with others.
- Connectors turned on in your Claude account, such as Gmail or Drive, come with that login. The walls around a machine don't stop Claude from using them, so turn off the ones you don't want there.
- **GitHub**: choose *Sign in to GitHub* to let Claude push and open private projects there. It is a login of its own, which reaches every repository of that account; you can withdraw it on GitHub under Settings, Applications (GitHub CLI).

</details>

<details>
<summary><b>What goes along with a chat</b></summary>

- **Connect your server, once**: on the management page choose *Connect Updraft* and paste the link in the app, under *Account and sync*, *Your server for Claude*. Updraft restarts once.
- **Use it**: pick your server at *Runs on*, for a new chat or at the top of one you have. The project goes along with its commits and unsaved changes, up to about 190 MB. *Move it here* brings everything back. All your projects live in that one machine, each in its own folder. Several chats in one project each get a folder of their own (a git worktree).
- `.env` files only go along if you say so, and never come back. Files that can run by themselves on your computer (Claude or editor settings, git hooks) only come back after you agree.

</details>

<details>
<summary><b>Memory, sleep and updates</b></summary>

- It can reach the internet, but not this server, your network, Tailscale or other machines. It can't send mail.
- Deleting a machine deletes everything on it, the logins too.
- **Memory**: a machine gets half of the server's memory, at least 4 GB and at most 8 GB. `MACHINE_MEMORY` in `.env` changes it.
- **How many fit**: a machine only starts if the server has the memory and disk for it at that moment, after setting some aside for the server itself. `MACHINES_MAX` in `.env` can set a lower limit.
- **Sleep**: after half an hour without a working or waiting chat, anyone looking, or a busy processor, a machine shuts down and frees its memory. A message starts it again. `sudo touch /etc/updraft-stay-on` inside it keeps it on.
- A machine has a sync account of its own. It can't read your other chats, projects or settings, or ask your computers to do anything.
- Beta: a machine keeps the version of Updraft it was made with. After an update, move its chats back and delete it: the next chat gets a new one.
- New machines use the newest system; existing ones keep theirs. Update inside one with `sudo apt update && sudo apt upgrade`.

</details>

### A VPS without virtual machines
Put `no-vm` instead of `machines` in `.env`, such as `COMPOSE_PROFILES=https,no-vm`, and Claude works in a locked-down container instead.

> [!WARNING]
> A container shares its kernel with the server, so it is less of a wall than a virtual machine: a serious bug in Linux could let a program out of it. Use it on a VPS that does nothing else.

- There is one workspace, for one person. Others you invite can sync, but not run Claude there.
- The firewall is the same: internet, but not the server, its network or the cloud provider's own addresses.
- Claude can't become root there, so no `sudo` or `apt install`. The usual tools (git, Node, Python, a compiler) are there, and `npm` and `pip` install inside a project.
- It doesn't go to sleep. `MACHINE_MEMORY` in `.env` sets the most memory it may use; without it there is no limit.
- Going from one to the other makes a new workspace: move your chats back first.

## Signing in to the server
- **Sign-in key**: made in your browser, kept in your password manager. The server only has its public half and checks a signature, so nothing on the server can sign in as you.
- **Passkey**: can be added afterwards. It belongs to one address.
- **Another device**: under Your sign-in, make a link that works once, or scan it as a QR code.
- **Lost key**: an admin makes a new link under People. If you are the only admin: `docker compose exec server node server/self-host/server.mjs link`
- Nobody can sign up. People get an account through an invite from an admin.

## Updating and backups
```sh
git pull
docker compose build --pull --no-cache
docker compose up -d
```
Do this about once a month, also when there is no new version: it brings in security fixes for the system, the web server and the part that runs the machines. Machines shut down and start again.

Back up first. `updraft-backup.tgz` has everyone's synced data and the secret that locks it, so keep it somewhere safe:
```sh
docker compose stop server
docker compose run --rm -T --no-deps --entrypoint tar server -C /data -cz . < /dev/null > updraft-backup.tgz
docker compose start server
```
Putting it back, which replaces what is there now:
```sh
docker compose stop server
docker compose run --rm -T --no-deps --entrypoint sh server -c 'rm -rf /data/* && tar -C /data -xz' < updraft-backup.tgz
docker compose start server
```
Machines are not in it: push your work, as on any computer.

## How it is kept safe
- The server runs without root or any system rights, on a read-only disk, and only listens on this computer. HTTPS, a tunnel or Tailscale is the way in.
- It answers only to the addresses in `ADDRESS`, limits tries per visitor, and gets no copy of any private key.
- Synced data is encrypted by the apps. By default the server keeps a locked copy of the key, so signing in is enough on a new computer; with Enhanced Protection in the app it has none.
- Machines are virtual machines, not containers, unless you choose `no-vm`. Each runs as a system user of its own, and a firewall that is loaded before any machine keeps them off everything nearby. Their service is on a separate network, without access to accounts, the database or Docker.
- Whoever can sign in to the server computer itself can read what is on it, also inside machines.

## What is different from Updraft's cloud
- No email or Google sign-in, and no notifications on your iPhone: those go through Updraft's own Apple account.
- Updates of the apps still come from Updraft, signed, never from your server.

## License
[PolyForm Noncommercial 1.0.0](LICENSE.md). In short: use it, read it and change it for anything that isn't commercial. Selling it, or running it as a paid service, isn't allowed. Updraft stays the owner.
It covers everything here that is Updraft's. Claude Code is Anthropic's and isn't part of this; other packages have their own licenses.

<details>
<summary><b>Checks, for changing the code</b></summary>

`cd server && npm ci && npm run check:own`. With machines running: `node self-host/check-machines.mjs <link> [address:port a machine must not reach …]`.

</details>
