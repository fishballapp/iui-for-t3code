# iui-for-t3code: Reference for Agents

Complete technical guide for AI coding agents helping a user understand, install, configure, self-host, extend, or debug `iui-for-t3code`.

For day-to-day rendering of interactive UI rounds inside T3 Code, see [`skills/iui/SKILL.md`](skills/iui/SKILL.md) and [`skills/iui/EXTENDING.md`](skills/iui/EXTENDING.md).

## 1. What `iui-for-t3code` is

`iui-for-t3code` is an unofficial open-source CLI (`@fsh.ba/iui-for-t3code`), Web Component kit, loopback callback daemon, and optional live-only Cloudflare Relay Worker for [T3 Code](https://t3.codes).

### Why it exists alongside T3 Code's `html_render`

T3 Code's `html_render` tool displays HTML inside a sandboxed iframe (`sandbox="allow-scripts allow-forms allow-popups allow-downloads"`), but it is one-way:
- It has no built-in round-trip persistence or thread wake-up.
- Reloading or opening the thread on another device loses form input.
- Every turn would require the agent to re-author UI controls, validation, theme styling, and canvas drawing code from scratch.
- Even if T3 Code adds a lightweight built-in `window.t3.submit` helper (text-only JSON), it does not provide draft autosave, multi-round carry-forward/locking, `<ui-canvas>` screenshot markup + PNG file export, or reusable `--use` domain components.

`iui-for-t3code` layers all of those on top of `html_render` without modifying T3 Code:
1. An agent writes a small HTML body fragment (custom HTML/CSS/JS widgets calling `window.IUI`, stock `<ui-*>` tags, or custom `--use` components) and runs `iui-for-t3code render body.html --title "..."`.
2. The CLI compiles a single self-contained HTML file (inlining CSS, JS, local images as `data:` URIs, and local `.html` mockups as base64 `data-iui-html-b64` payloads) and starts a shared loopback daemon on `127.0.0.1:4180`.
3. The agent displays that HTML file inline via T3 Code's `html_render`.
4. When the user edits state, drafts autosave to `~/.iui-for-t3code/sessions/<id>/rounds/<n>/draft.json`. When the user submits via a custom `IUI.submit(...)` action or optional `<ui-submit>` (on desktop or phone), the daemon saves `result.json` (writing any canvas/uploaded images to `assets/` with absolute paths in `result.json`) and wakes the T3 thread via `t3 thread send`.

## 2. Repository layout

| Path | Package | Role |
| --- | --- | --- |
| `packages/cli` | `@fsh.ba/iui-for-t3code` | Zero-runtime-dependency bundled CLI (`dist/bin.mjs`), embedded `kit.css` + `kit.js`, loopback daemon, and WebSocket relay client |
| `packages/protocol` | `@iui-for-t3code/protocol` | Effect Schema WebSocket tunnel frames, strict subpath allowlist (`isAllowedRelaySubpath`), constant-time compare, and 512 KiB chunking/reassembly |
| `apps/worker-relay` | `@iui-for-t3code/worker-relay` | Single Cloudflare Worker (`MachineRelay` SQLite Durable Object, zero D1/R2/KV, dual static + Polar auth, plus `wrangler.selfhost.jsonc`) |
| `skills/iui` | *(skill)* | Agent skill (`SKILL.md`, `EXTENDING.md`) installable via `npx skills add fishballapp/iui-for-t3code` |

## 3. Transport architecture & fallback order

Every compiled card embeds the machine's random 128-bit `machineId`, per-session 192-bit `token`, loopback URL (`http://127.0.0.1:4180`), and whichever remote base URLs were configured at render time (`public-url`, `relay-url`).

At runtime inside the iframe, `kit.js` probes transports automatically in order:

1. **Localhost** (`http://127.0.0.1:4180`, ~700 ms probe + `machineId` check): used on the same machine as T3 Code.
2. **Direct HTTPS URL** (`public-url`, ~2.5 s probe, e.g. Tailscale Serve): optional direct HTTPS path to the daemon on the user's tailnet. The daemon strictly allowlists only loopback hosts and the configured `public-url` hostname.
3. **Relay Worker** (`relay-url`, ~4.5 s probe): forwards browser `GET /health`, `POST /sessions/:id/rounds/:n/(state|draft|submit|assets/:file)`, and headless `POST /callbacks/:id` calls over a live WebSocket tunnel maintained by the local daemon to a `MachineRelay` Durable Object keyed by `machineId`. The daemon proactively refreshes idle sockets every 5 hours before the hosted relay's 6-hour Polar re-auth window.
4. **Native `window.t3?.submit`** (when available in T3 Code, text-only JSON <= 15 KB, no binary/canvas images): automatic fallback if the host machine is unreachable.
5. **Copy answers**: copies JSON to clipboard (with manual textarea fallback) so the user can paste into chat and the agent runs `iui-for-t3code import <session>`.

### Live-only design (no offline queue)

The relay is intentionally **live-only**:
- When the host machine is asleep or offline, `t3 thread send` cannot run and the agent cannot wake anyway.
- The relay Worker persists zero user answers, drafts, notes, or screenshots. Everything streams in memory (chunked at 512 KiB per WebSocket frame up to 20 MiB total) directly to the live daemon.
- If the host is offline, the card shows a host-offline state with **Retry** and **Copy answers** (or native `t3.submit` if available).

### Portable draft assets

Uploaded or drawn `<ui-canvas>` backgrounds in drafts are saved as portable `iui-asset://<round>/<filename>` references (never `http://127.0.0.1/...` URLs) and fetched via authenticated `POST` over whichever transport is active, so drafts work identically across desktop and phone.

## 4. Install & setup recipes

Requires **Node.js 26+**.

### Base install (required for all modes)

```sh
npm install -g @fsh.ba/iui-for-t3code
npx skills add fishballapp/iui-for-t3code
```

Verify installation:

```sh
iui-for-t3code --version
iui-for-t3code doctor
```

### Mode A: Hosted Relay (`https://iui-for-t3code.fsh.ba`, recommended default)

- **Pricing:** $3/month or $24/year via Polar (`https://buy.polar.sh/polar_cl_AFmlSXPhz4r7db8o6psS0f5roLzNl5fyKXT1w1Ojqzx`), cancel anytime.
- **Auth:** Polar issues a license key (`IUI-*`) after checkout. No user accounts or dashboard needed.
- **Storage:** Live-only. Only hashed license validation cache entries touch Durable Object storage; zero user payloads are ever stored at rest.

Configure once per machine (since `relay-url` defaults to `https://iui-for-t3code.fsh.ba` whenever `relay-token` is set):

```sh
iui-for-t3code config set relay-token <your-polar-license-key>
# Or pipe via stdin to avoid shell history:
printf '%s' '<your-polar-license-key>' | iui-for-t3code config set relay-token -
iui-for-t3code relay test
```

### Mode B: Self-hosted Cloudflare Relay Worker (free, open source)

Works on the **Cloudflare Workers Free plan** (SQLite Durable Objects, zero D1/R2/KV).

```sh
git clone https://github.com/fishballapp/iui-for-t3code.git
cd iui-for-t3code
pnpm install
npx wrangler deploy -c apps/worker-relay/wrangler.selfhost.jsonc
npx wrangler secret put RELAY_TOKEN -c apps/worker-relay/wrangler.selfhost.jsonc
```

Configure each machine running T3 Code:

```sh
iui-for-t3code config set relay-url https://iui-for-t3code-relay.<your-subdomain>.workers.dev
iui-for-t3code config set relay-token <your-relay-token>
iui-for-t3code relay test
```

Dual-mode Worker auth details:
- Static `RELAY_TOKEN` secret: constant-time checked on daemon `/v1/machines/:machineId/ws` and `/status` (`Authorization: Bearer <token>`).
- Optional Polar License Keys (`POLAR_ORGANIZATION_ID`, `POLAR_BENEFIT_ID`): validated against Polar's public license validate endpoint with 1h DO cache, 24h unreachable/429 grace, capped in-memory negative cache, and 6h socket re-auth.
- Fails closed (`503`) if neither auth mode is configured.

### Mode C: Tailscale Serve / direct HTTPS URL (free, no relay)

```sh
tailscale serve --bg http://127.0.0.1:4180
iui-for-t3code config set public-url https://<your-machine>.<your-tailnet>.ts.net
```

Works on any device on the same tailnet while the host is awake.

### Mode D: Localhost only + Copy fallback (free, zero setup)

No extra configuration. Localhost cards submit directly to `127.0.0.1:4180`; remote devices show **Copy answers**, and the user pastes the JSON into chat for the agent to run `iui-for-t3code import <session>`.

## 5. CLI reference

```sh
iui-for-t3code render <body.html | -> --title "…" [--session <id>] [--use <path>]... [--thread <id>]
iui-for-t3code read [session] [--round <n>] [--draft]
iui-for-t3code import [session] [--round <n>] [--force]   # reads pasted answers JSON from stdin
iui-for-t3code callback create [--prompt "…"] [--thread <id>]
iui-for-t3code callback close <id>
iui-for-t3code config get | set <public-url|relay-url|relay-token> <value|-> | unset <key> | path
iui-for-t3code relay status | test
iui-for-t3code doctor
iui-for-t3code stop
```

### Environment variable overrides

| Variable | Purpose | Default |
| --- | --- | --- |
| `IUI_FOR_T3CODE_HOME` | State directory (config, `machine-id`, sessions) | `~/.iui-for-t3code` |
| `IUI_FOR_T3CODE_PORT` | Loopback daemon HTTP port | `4180` |
| `IUI_FOR_T3CODE_PUBLIC_URL` | Direct HTTPS base URL override (e.g. Tailscale Serve) | unset |
| `IUI_FOR_T3CODE_RELAY_URL` | Relay Worker base URL override | `https://iui-for-t3code.fsh.ba` (when token set) |
| `IUI_FOR_T3CODE_RELAY_TOKEN` | Relay token / Polar license key override | unset |
| `IUI_FOR_T3CODE_IDLE_MS` | Daemon idle auto-shutdown timeout in ms | `86400000` (24 h) |

### Local files (`~/.iui-for-t3code/`, mode `0700` / `0600`)

- `config.json`: persisted `publicUrl`, `relayUrl`, `relayToken`.
- `machine-id`: random 128-bit hex machine identifier (automatically rotated if `relay-token` is changed to a new token).
- `daemon.json`: running daemon PID, port, shutdown token, and version/config hashes.
- `sessions/<id>/meta.json`: session metadata, 192-bit session token, T3 thread ID, latest round.
- `sessions/<id>/rounds/<n>/`: `page.html`, `draft.json`, `result.json`, and `assets/`.
- `callbacks/<id>/`: one-shot headless callback `meta.json` and exact raw `payload` bytes.

## 5b. Headless callbacks (external webapps & scripts)

Any external webapp, dev server, or script that does not use `iui` components can send an arbitrary report (JSON, Markdown, binary — up to 20 MiB) back to the originating T3 Code thread:

```sh
iui-for-t3code callback create --prompt "Review the QA report and propose fixes."
# -> {"id":"cb-...","url":"https://iui-for-t3code.fsh.ba/v1/r/.../callbacks/cb-...","token":"...","expiresAt":"..."}
```

- `url` picks the widest configured transport (`relay` -> `direct` -> `localhost`).
- Pass `url` and `token` to the webapp (never put `token` in a URL query string).
- When finished, the webapp sends a plain `POST` with `Authorization: Bearer <token>` and any body:
  ```js
  await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(report),
  });
  ```
- One-shot and expires after 24 hours (`200 { ok: true }` on wake, `202 { ok: true, notified: false }` if saved on disk but wake failed, `409` once used or closed, `410` once expired). Up to 100 open callbacks are allowed locally; revoke unused ones with `iui-for-t3code callback close <id>`.
- The daemon saves exact untouched bytes to `~/.iui-for-t3code/callbacks/<id>/payload` (recording `contentType` in `meta.json`) and wakes the thread with the creator-defined prompt and `File:` path. The receiving agent parses or decodes `payload` deterministically according to the format the webapp sent.
- If a request returns `503`, wait ~1 second and retry once (`409` on retry means the first attempt likely arrived or the callback was closed). Self-hosted relay operators must redeploy `apps/worker-relay` (`wrangler deploy`) so `POST /callbacks/:id` is allowed at the edge.

## 6. Custom UIs, `window.IUI`, & stock components

Every round exposes `window.IUI` (`set`, `get`, `note`, `message`, `draft`, `submit`, `status`, `copy`, `on('hydrate' | 'change' | 'status')`, `define`, `field`, `submitLabel`) and auto-injects a sticky top system bar (hidden while healthy; automatically shows `Sent`, `Replaced by round N`, `Host machine is offline`, `Connection lost`, validation alerts, and slow-submit status).

Pages must explicitly include either a user-triggered `IUI.submit(...)` call or `<ui-submit></ui-submit>` (submit is never auto-appended; `iui-for-t3code render` rejects pages with neither).

Optional stock Web Components (all accept shared attributes `name`, `label`, `hint`, `value`, `required`, `note`):
- `<ui-choice>`: single or multi-select (`options`, `multi`, `other`, `<ui-option value recommended>`).
- `<ui-triage>`: shared verdict buttons per `<ui-item value [verdict]>`.
- `<ui-range>`: discrete stops or slider + number input (`min`, `max`, `step`, `unit`, `left`, `right`).
- `<ui-text>`: single-line (`rows="1"`) or multiline text input.
- `<ui-canvas>`: pin callouts, 4-color pen/eraser, undo, paste/upload over `src`, exported as PNG on submit.
- `<ui-submit>`: optional standard submit footer (`label`, `no-message`, `placeholder`).

Reusable domain components can be loaded locally via repeatable `--use <file-or-dir>` and registered through `window.IUI.define(tag, { attrs, mount(el, field) })`. Local `src` paths on any element inline automatically (images as `data:` URIs, `.html` files as `data-iui-html-b64`). See [`skills/iui/EXTENDING.md`](skills/iui/EXTENDING.md) for the complete API contract.

## 7. Privacy & security model

- **Zero user payloads at rest on the relay:** `MachineRelay` DO never writes answers, drafts, notes, or images to storage.
- **No tokens in remote URLs:** browser `state`, `draft`, `submit`, and `assets` calls send the session token in `POST` JSON bodies (`Content-Type: text/plain;charset=UTF-8`, CORS-safelisted), and headless callbacks authenticate strictly via `Authorization: Bearer <token>` (never query strings or body). The relay strips query strings on non-`/health` paths, the daemon ignores `?token=` on non-local requests (and always on callbacks), and Cloudflare Worker invocation logs are disabled (`invocation_logs: false`).
- **Strict edge subpath allowlist:** only `GET /health`, `GET|POST /sessions/:id/rounds/:n/state`, `POST /sessions/:id/rounds/:n/(draft|submit)`, `GET|POST /sessions/:id/rounds/:n/assets/:file`, and `POST /callbacks/:id` can cross the relay. Local-only endpoints (`/shutdown`, `/full/*`) are blocked at the edge.
- **Relay origin XSS isolation:** all relay responses carry `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`; response `Content-Type` is strictly allowlisted to `application/json` and raster images (`png`, `jpeg`, `webp`, `gif`, `avif`), downgrading everything else (including SVG/HTML) to `application/octet-stream` with `Content-Disposition: attachment`.
- **Tenant & host isolation:** each `machineId` persists its owner key hash on first authenticated connect so another valid key cannot hijack the machine while online or offline. The local daemon validates `Host` headers against loopback + configured `public-url` only.

## 8. Troubleshooting

- **Check daemon and relay health:** run `iui-for-t3code doctor` and `iui-for-t3code relay test`.
- **Port `4180` already in use by an older daemon:** stop the old process (or set `IUI_FOR_T3CODE_PORT=<port>`), then run `iui-for-t3code doctor`.
- **Rotating relay tokens / switching Polar license keys:** run `iui-for-t3code config set relay-token <new-key>`. The CLI automatically rotates `machine-id` and restarts the daemon so new renders and callbacks bind cleanly under the new key (existing relay callback URLs issued under the old `machine-id` stop routing).
- **Phone shows "Host machine is offline":** verify the host machine is awake and `iui-for-t3code doctor` reports `daemon.relay.connected: true`, then tap **Retry** on the card.
- **Agent didn't wake after Submit:** check `t3CliExecutable` and `t3ThreadId` in `iui-for-t3code doctor`; answers are still saved on disk and readable via `iui-for-t3code read <session>`.
