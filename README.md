<div align="center">

# iui-for-t3code

**Bespoke interactive UIs, screenshot markup, and phone submissions for [T3 Code](https://t3.codes).**

[![npm](https://img.shields.io/npm/v/@fsh.ba/iui-for-t3code)](https://www.npmjs.com/package/@fsh.ba/iui-for-t3code)
[![CI](https://github.com/fishballapp/iui-for-t3code/actions/workflows/ci.yml/badge.svg)](https://github.com/fishballapp/iui-for-t3code/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Why not `html_render`?](#why-not-just-t3-codes-html_render) · [Install](#install) · [Free & self-hosted](#free--self-hosted-options) · [For agents](readme-for-agents.md)

</div>

Long decisions in T3 Code turn into messy chat threads. `iui-for-t3code` lets your agent build bespoke interactive UIs (clickable visual pickers, live previews, custom `--use` components, or quick `<ui-*>` building blocks) inside T3 Code, autosave drafts, and wake the thread automatically when you submit from your computer or phone. *(Unofficial community tool. Requires Node.js 26+.)*

<table>
  <tr>
    <th>Desktop (T3 Code)</th>
    <th>Phone (synced live via relay)</th>
  </tr>
  <tr>
    <td><img src="assets/demo-desktop.png" alt="Interactive UI round on desktop showing choice, triage, range slider, and annotated canvas mockup" width="520" /></td>
    <td><img src="assets/demo-phone.png" alt="Same interactive UI round synced live on a phone over the relay" width="255" /></td>
  </tr>
</table>

> **🤖 Explore or set up with your own agent:** paste this into your agent chat:
> ```text
> Read https://raw.githubusercontent.com/fishballapp/iui-for-t3code/main/readme-for-agents.md and help me understand or set up iui-for-t3code.
> ```

---

## Why not just T3 Code's `html_render`?

`html_render` is one-way. It shows HTML in a sandboxed iframe, then stops. `iui-for-t3code` runs on top of `html_render` with zero changes to T3 Code:

| | Plain `html_render` | `iui-for-t3code` |
| --- | :---: | --- |
| **Send answers & wake thread** | ❌ | ✅ Saves JSON + wakes thread (`t3 thread send`) |
| **Drafts across reloads** | ❌ | ✅ Autosaved and synced across desktop & phone |
| **Multi-round reviews** | ❌ | ✅ Carries answers forward, locks older rounds |
| **Screenshot markup** | ❌ | ✅ `<ui-canvas>` pins, pen, upload saved as PNG |
| **Custom UIs & kit** | ❌ | ✅ Bespoke HTML/JS via `window.IUI` + `<ui-*>` + `--use` |
| **External webapp callbacks** | ❌ | ✅ One-shot `POST` from any webapp or `curl` (`callback create`) |
| **Submit from your phone** | ❌ | ✅ Live relay or Tailscale back to your machine |

**One limit:** remote submissions are live-only. Your host machine needs to be awake so your agent can wake up and run. If it's asleep, the card shows **Retry** and **Copy answers**.

---

## Install

### 1. Install the CLI and `iui` skill

```sh
npm install -g @fsh.ba/iui-for-t3code
npx skills add fishballapp/iui-for-t3code
```

Desktop use works right away. Your first render starts a lightweight local daemon on `127.0.0.1:4180` automatically.

### 2. Enable phone submissions (Hosted Relay)

Submit cards, drafts, and canvas screenshots from your phone anywhere your host machine is awake:

- 💳 **$3/month** or **$24/year** via Polar (covers Cloudflare hosting, cancel anytime)
- 🔒 **Live-only:** zero answers, drafts, or screenshots are ever stored at rest
- 🔑 **No account:** checkout gives you a license key to paste once per machine

**[Get a Hosted Relay license key →](https://buy.polar.sh/polar_cl_AFmlSXPhz4r7db8o6psS0f5roLzNl5fyKXT1w1Ojqzx)**

```sh
iui-for-t3code config set relay-token <your-license-key>
iui-for-t3code relay test
```

*(Uses `https://iui-for-t3code.fsh.ba` by default.)*

---

## Free & self-hosted options

Prefer not to pay? Every free path uses the same CLI and open-source relay code.

| Option | Cost | Phone submit | Setup |
| --- | --- | --- | --- |
| ☁️ **Hosted Relay** *(default)* | $3/mo or $24/yr | Anywhere | Paste Polar license key |
| 🛠️ **Self-hosted Cloudflare Worker** | Free (CF Free plan) | Anywhere | 2 Wrangler commands |
| 🔗 **Tailscale Serve** | Free | On your tailnet | Set `public-url` |
| 💻 **Localhost only** | Free | Copy & paste | Zero setup |

### 🛠️ Self-host on Cloudflare (free, open source)

Single Worker + one SQLite Durable Object per machine. No D1, R2, or KV, and zero payload storage at rest.

```sh
git clone https://github.com/fishballapp/iui-for-t3code.git
cd iui-for-t3code
pnpm install
npx wrangler deploy -c apps/worker-relay/wrangler.selfhost.jsonc
npx wrangler secret put RELAY_TOKEN -c apps/worker-relay/wrangler.selfhost.jsonc
```

Then connect each machine:

```sh
iui-for-t3code config set relay-url https://iui-for-t3code-relay.<your-subdomain>.workers.dev
iui-for-t3code config set relay-token <your-relay-token>
iui-for-t3code relay test
```

### 🔗 Tailscale Serve (free, no relay)

```sh
tailscale serve --bg http://127.0.0.1:4180
iui-for-t3code config set public-url https://<your-machine>.<your-tailnet>.ts.net
```

### 💻 Localhost only (free, zero setup)

Skip step 2. Desktop talks directly to `127.0.0.1:4180`; phones switch to **Copy answers** so you can paste into chat.

---

## Details & license

CLI reference, transport fallback order, security architecture, and custom `--use` components live in [`readme-for-agents.md`](readme-for-agents.md) and [`skills/iui/`](skills/iui/).

MIT License.
