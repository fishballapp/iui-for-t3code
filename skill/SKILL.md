---
name: iui-for-t3code
description: >-
  Interactive HTML rounds in T3 Code using native Web Components, a local
  callback daemon, and optional remote relay. Use whenever structured visual,
  design, copy, triage, comparison, canvas annotation, or planning feedback
  from the user is clearer than chat prose.
---

# iui-for-t3code

Render interactive `html_render` pages in T3 Code that save drafts, work across desktop and phone (when configured with Tailscale or a relay), wake the thread on submit, and return structured JSON.

## When NOT to use

- A single short text question or trivial yes/no — ask in chat or the native question tool.
- Purely static charts or diagrams with no user input — use plain `html_render`.

## Workflow

`iui-for-t3code` must be on `PATH` (`npm i -g @fsh.ba/iui-for-t3code`).

1. **Render:** write an HTML body fragment (no `<html>`/`<head>`/`<body>` shell; use `<h2>`, `<p>`, `<details>` for structure) and compile it:
   ```sh
   iui-for-t3code render body.html --title "Short title" [--session <id>] [--use <path>]...
   ```
   Prints `{ "session", "round", "path", "fullUrl", ... }`. Pass `--session <id>` for follow-up rounds (previous answers carry forward as `untouched` and lock the prior round).
   The CLI starts a shared loopback callback daemon on `127.0.0.1:4180` (and connects to the configured relay if enabled) — leave it running across turns.
2. **Preview & display:** run `html_preview` with `path` (check the PNG and console for any red validation strip), then `html_render` with `path`, `title`, and `contentHeight`.
   **Wake-up rule:** end your turn with **no open question tool**. On Submit, the daemon sends `[iui-for-t3code <session> round <n>] Submitted...` to this thread via `t3 thread send` (which would answer an open question instead of starting a new turn).
3. **Read:** when woken (or after the user says done), read the saved result:
   ```sh
   iui-for-t3code read <session> [--round <n>] [--draft]
   ```
   If the user pasted copied answers from a phone or another machine, pipe them into `iui-for-t3code import <session>` to produce the same result file.

## Core components

Shared attributes on every field: `name` (required), `label`, `hint`, `value`, `required`, `note` (always writes to `notes[name]`, never changes answer shape).

| Tag | Purpose | Own attributes | `answers[name]` |
|---|---|---|---|
| `<ui-choice>` | Pick one or more (`<ui-option value recommended>` or `options`) | `options`, `multi`, `other` | `"id"` or `["id"]` (`other` text in `notes["name.other"]`) |
| `<ui-triage>` | Give each `<ui-item value [verdict]>` one shared verdict | `options` | `{ "itemId": "verdict" }` |
| `<ui-range>` | Number or scale (discrete stops or slider + editable number) | `min`, `max`, `step`, `unit`, `left`, `right` | `number` |
| `<ui-text>` | Single-line (`rows="1"`) or multiline text | `rows`, `placeholder` | `string` |
| `<ui-canvas>` | Pin callouts + 4-color pen/eraser/undo/paste/upload over `src` | `src`, `height` | `{ "image": "/abs.png", "pins": [{ "n", "x", "y", "text" }] }` |
| `<ui-submit>` | Optional footer (auto-appended if omitted) | `label` | Adds `"Anything else?"` -> `message` |

- Short options syntax: `options="fix=Fix now,skip=Skip,later"`.
- Local `src` paths on any element are inlined automatically (images as `data:` URIs, `.html` files as `srcdoc` payloads).

## Example

```html
<h2>Launch decisions</h2>
<ui-choice name="db" label="Primary database" required note>
  <ui-option value="sqlite" recommended><strong>SQLite</strong><br>Single file, zero ops.</ui-option>
  <ui-option value="postgres"><strong>Postgres</strong><br>Managed, higher ceiling.</ui-option>
</ui-choice>
<ui-range name="density" label="Density" min="1" max="5" left="Dense" right="Airy"></ui-range>
<ui-canvas name="markup" label="Mark up screenshot" src="/abs/path/screen.png"></ui-canvas>
```

## Result envelope

```json
{
  "v": 1, "session": "a1b2c3d4", "round": 1,
  "answers": { "db": "sqlite", "density": 3 },
  "notes": { "db": "Only if backups stay automatic" },
  "message": "Ship this week",
  "untouched": [], "unanswered": [], "invalid": {}
}
```

## One-off widgets & extensions

For a one-off custom widget in inline `<script>`, call `T3UI.set(name, value)` (any `Blob`, `HTMLCanvasElement`, or `data:image/*` is saved to disk and replaced with an absolute path on submit). For reusable domain components (`T3UI.define` and `--use`), read [EXTENDING.md](EXTENDING.md).
