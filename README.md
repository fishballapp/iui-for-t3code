# iui-for-t3code

Interactive HTML UI rounds for [T3 Code](https://t3.codes) (unofficial community tool).

Render declarative Web Component forms (`<ui-choice>`, `<ui-triage>`, `<ui-range>`, `<ui-text>`, `<ui-canvas>`, and custom `--use` extensions) inside T3 Code's `html_render` cards — with draft autosave, multi-round carry-forward/locking, canvas screenshot annotation, automatic thread wake-up (`t3 thread send`), and optional remote submission from your phone.

## Install

Requires Node.js 26+.

```sh
npm install -g @fsh.ba/iui-for-t3code
```

The CLI installs with zero runtime dependencies and exposes `iui-for-t3code`.

Add the agent skill from [`skill/SKILL.md`](skill/SKILL.md) (and [`skill/EXTENDING.md`](skill/EXTENDING.md) for custom components) to your agent skills directory.

## How it works

1. Your agent writes a short HTML fragment using core `<ui-*>` components (or custom `--use` components) and runs `iui-for-t3code render body.html --title "..."`.
2. The CLI compiles a self-contained HTML page (inlining CSS, JS, local images, and HTML mockups) and ensures a lightweight loopback daemon is running on `127.0.0.1:4180`.
3. Your agent shows the page inline via T3 Code's `html_render` tool.
4. When you click **Send to agent**, answers (and any `<ui-canvas>` drawings/uploads) save to `~/.iui-for-t3code/sessions/<id>/rounds/<n>/result.json` and the daemon wakes the thread with `t3 thread send`.

## Reaching your machine from your phone (4 options)

Every rendered card tries your configured transports automatically in order: **localhost -> direct URL (e.g. Tailscale) -> Relay Worker -> native `t3.submit` (when available) -> Copy answers**.

| Option | Cost | Works on phone? | Setup |
| --- | --- | --- | --- |
| **1. Localhost + Copy fallback** *(default)* | Free | Copy & paste into chat | Zero setup |
| **2. Tailscale Serve / your own URL** | Free | Yes, on your tailnet (host awake) | Point `public-url` at your HTTPS URL |
| **3. Self-hosted Cloudflare Relay Worker** | Free (Cloudflare Free plan) | Yes, from anywhere (host awake) | 2 Wrangler commands below |
| **4. Hosted Relay (`iui-for-t3code.fsh.ba`)** | $3/mo or $24/yr | Yes, from anywhere (host awake) | Paste Polar license key |

### Option 1: Localhost only (default)

Nothing to configure. On the same machine as T3 Code, drafts and submissions go straight to `127.0.0.1:4180`. On another device, the button switches to **Copy answers** (paste into chat and the agent runs `iui-for-t3code import`).

### Option 2: Direct URL over Tailscale Serve (free, no relay)

Expose the local daemon on your tailnet with HTTPS:

```sh
tailscale serve --bg http://127.0.0.1:4180
iui-for-t3code config set public-url https://<your-machine>.<your-tailnet>.ts.net
```

The daemon allowlists your configured `public-url` hostname while still rejecting arbitrary `Host` headers and requiring each session's 192-bit token.

### Option 3: Self-host the Cloudflare Relay Worker (free, open source)

The relay is a single **live-only** Cloudflare Worker with one SQLite Durable Object per machine — **no D1 database, no R2 bucket, no KV namespace, and zero user data stored at rest** (answers, drafts, and canvas PNGs stream through memory straight to your live local daemon and are never persisted on Cloudflare).

Deploy it to your own Cloudflare account (works on the Free plan):

```sh
git clone https://github.com/fishballapp/iui-for-t3code.git
cd iui-for-t3code
pnpm install
npx wrangler deploy -c apps/worker-relay/wrangler.selfhost.jsonc
npx wrangler secret put RELAY_TOKEN -c apps/worker-relay/wrangler.selfhost.jsonc
```

Then configure the CLI on each machine running T3 Code:

```sh
iui-for-t3code config set relay-url https://iui-for-t3code-relay.<your-subdomain>.workers.dev
iui-for-t3code config set relay-token <your-relay-token>
iui-for-t3code relay test
```

### Option 4: Hosted Relay (`iui-for-t3code.fsh.ba`)

If you'd rather not deploy a Cloudflare Worker yourself, we run a hosted instance at `https://iui-for-t3code.fsh.ba` for **$3/month** or **$24/year** (priced modestly to cover Workers & Durable Objects hosting costs). Like self-hosting, it is **live-only** and stores zero answers, drafts, or screenshots at rest.

**[Get a Hosted Relay license key ->](https://buy.polar.sh/polar_cl_AFmlSXPhz4r7db8o6psS0f5roLzNl5fyKXT1w1Ojqzx)**

After checkout, Polar issues a license key — configure it once per machine:

```sh
iui-for-t3code config set relay-token <your-polar-license-key>
iui-for-t3code relay test
```

(`relay-url` defaults to `https://iui-for-t3code.fsh.ba` whenever `relay-token` is set.)

## CLI reference

```sh
iui-for-t3code render <body.html | -> --title "…" [--session id] [--use path]... [--thread id]
iui-for-t3code read [session] [--round n] [--draft]
iui-for-t3code import [session] [--round n] [--force]
iui-for-t3code config get | set <public-url|relay-url|relay-token> <value|-> | unset <key> | path
iui-for-t3code relay status | test
iui-for-t3code doctor
iui-for-t3code stop
```

Environment overrides: `IUI_FOR_T3CODE_HOME`, `IUI_FOR_T3CODE_PORT`, `IUI_FOR_T3CODE_PUBLIC_URL`, `IUI_FOR_T3CODE_RELAY_URL`, `IUI_FOR_T3CODE_RELAY_TOKEN`, `IUI_FOR_T3CODE_IDLE_MS`.

## Privacy & security

- Session tokens are sent in `POST` JSON bodies (never query strings), and Cloudflare Worker invocation logs are disabled (`invocation_logs: false`).
- The relay Worker is strictly allowlisted to `/health` and `/sessions/:id/rounds/:n/(state|draft|submit|assets/:file)` — local-only endpoints (`/shutdown`, `/full/*`) are blocked at the edge.
- Every machine connects with a random 128-bit `machineId` and tenant-isolated key hash so another key cannot hijack an active machine tunnel.

## License

MIT
