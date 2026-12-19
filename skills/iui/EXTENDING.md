# Extending `iui`

Build custom interactive widgets inline with `<script>` and `window.IUI`, or share reusable local domain Web Components across projects with repeatable `--use <file-or-dir>`:

```sh
iui-for-t3code render body.html --title "Copy review" --use /path/to/components
```

- Directories load top-level `.css` files then `.js`/`.mjs` files in lexicographic order.
- Local paths only (no URLs, no manifests). Extension code runs inside the rendered page with that session's token; load only trusted local files.

## `window.IUI` API

```js
// Read and write state
IUI.set(name, value, { touch? })               // set field or custom key; autosaves draft
IUI.get(name)                                  // read current value of any field or custom key
IUI.note(name, text?)                          // get or set notes[name] (or "field.sub")
IUI.message(text?)                             // get or set the round's free-form message
IUI.draft()                                    // snapshot: { answers, notes, message, touched, untouched }

// Submit, status, and fallback
IUI.submit(answers?, { message?, notes?, force? }) // submit via localhost -> direct -> relay -> t3.submit -> copy
IUI.status()                                   // { conn, transport, roundStatus, locked, submitting, draftState, error, submittedAt, notified, latestRound }
IUI.copy()                                     // trigger copy-answers fallback programmatically

// Events (all return unsubscribe())
IUI.on('hydrate', ({ answers, notes, message, status, locked, fromDraft, fromPrevRound }) => {})
IUI.on('change', ({ name, value, state }) => {})
IUI.on('status', (status) => {})

// Reusable Web Components & <ui-submit> label
IUI.define(tag, { attrs, mount(el, field) })   // register a custom element
IUI.field({ name, el, restore, validate, onLock, serializeForSubmit }) // headless custom field
IUI.submitLabel(stringOrFn)                    // string or (state) => string for <ui-submit>
```

### `IUI.submit(answers?, opts?)` behavior

- **User-interaction guard:** requires at least one trusted user interaction (`pointerdown`, `keydown`, `click`, `submit`, or `input`) inside the page so scripts cannot auto-submit on page load. Without one, it resolves `{ ok: false, reason: 'no-user-activation' }` and surfaces a validation error in `html_preview`.
- **Optional merge:** passing an `answers` object merges those keys (marked touched) right before validation and submission, so one-click cards can call `IUI.submit({ theme: 'ink' })` in a single line.
- **Automatic transport & fallback:** waits for any in-flight transport probe, validates registered fields (soft first-pass warning unless `force: true`), and routes through `localhost -> directBase -> relayBase -> window.t3?.submit -> Copy answers`.
- **Return shape:** resolves to `{ ok: true, transport }` on submit, or `{ ok: false, reason }` (`'locked'`, `'submitting'`, `'no-user-activation'`, `'validation'`, `'host-offline'`, `'offline'`, `'copied'`, `'copy-drawer'`, `'error'`).

### `IUI.on('hydrate', fn)` behavior

- Fires once the initial server state loads (and again if a newer revision arrives from another device or a reconnect).
- If hydration already completed before `IUI.on('hydrate', fn)` is called, `fn` runs immediately with the latest hydrated state so late listeners never miss saved drafts or prior-round answers.

### Automatic system bar & locking

- `kit.js` auto-prepends a sticky top `.iui-system-bar` inside `#iui-root`. It stays `hidden` (`0px`) while healthy and renders automatically for `Sent`, `Replaced by round N`, `Host machine is offline`, `Connection lost`, validation alerts, errors, and slow submits (>300ms).
- `#iui-root` carries `data-iui-status="open" | "submitted" | "superseded"`. Any element with `data-iui-lock` automatically dims and disables pointer events when submitted or superseded.

## `IUI.define(tag, spec)` contract

- **Namespace:** `ui-*` is reserved for core. Defining a duplicate tag throws and shows a red validation strip.
- **Light DOM:** core mounts once after `DOMContentLoaded` (children are parsed) and renders the shared field shell (`label`, `hint`, `required`, optional `note`, inline error). Put your UI inside `field.content`; read original children from `field.origChildren`. Pass `noShell: true` to skip the card shell.
- **Optional `name`:** omit `name` on an element for a display-only component (`field.name === null`, excluded from `answers`/`untouched`/`unanswered`, still receives `field.onLock`).
- **Attributes:** list component-specific attributes in `attrs` so unknown attributes trigger a dev validation strip in `html_preview`. Shared attributes (`name`, `label`, `hint`, `value`, `required`, `note`) are always allowed.

### `field` handle

- `field.name`, `field.el`, `field.content`, `field.origChildren`, `field.locked`
- `field.attr(k)`: read attribute on host element.
- `field.get()` / `field.set(val)`: `field.set()` called during `mount()` or `restore()` does **not** mark the field as touched or trigger a draft save. Values may contain `Blob`, `HTMLCanvasElement`, or `data:image/*` at any depth; the daemon writes them to disk and replaces them with absolute paths on submit.
- `field.note(key, text?)`: get or set `notes[name]` (pass `key = ''`) or keyed sub-notes `notes["name.key"]` (omit `text` to read; persisted across drafts and reloads).
- `field.setInternal(data)` / `field.getInternal()`: draft-only state (not included in `result.json`), useful for restoring editable internal structures.
- `field.restore = (value, { fromDraft, fromPrevRound, internal, notes }) => {}`: restore UI from draft, previous round, or `IUI.set()`.
- `field.validate = (value) => string | null`: non-blocking validation message shown on submit.
- `field.onLock = (locked) => {}`: disable editing when a round is submitted or superseded.
- `field.serializeForSubmit = async () => value`: optional lazy serializer run only on submit (e.g. exporting a PNG).

### Restore precedence

1. Unsaved local edits in the current tab
2. Current round's saved draft (including `null` for cleared fields)
3. Explicit `value` attribute in the new HTML (starts `untouched`)
4. Previous round's answer for the same `name` (starts `untouched`; discard invalid/stale entries in `restore`)
5. Empty

## Shared CSS & local assets

- Use T3's `:root` theme variables directly (`--background`, `--foreground`, `--card`, `--secondary`, `--border`, `--ring`, `--primary`, `--primary-foreground`, `--accent`, `--accent-surface`, `--destructive`, `--warning`, `--success`, `--radius`, `--font-sans`, `--font-mono`).
- Core exposes `--ui-gap`, `--ui-tap` (44px) and utility classes `.ui-btn`, `.ui-btn-primary`, `.ui-btn-ghost`, `.ui-btn-sm`, `.ui-pill`, `.ui-row`, `.ui-grid`, `.ui-muted`.
- `iui-for-t3code render` inlines local `src` attributes on any element:
  - Images (`.png`, `.jpg`, `.webp`, `.gif`, `.svg`) become `data:` URIs.
  - `.html`/`.htm` files (with their local CSS/JS/images inlined) are stored as UTF-8 base64 in `data-iui-html-b64` (with `data-iui-src-name`), ready to decode and assign to an `<iframe srcdoc>`.
- Draft images uploaded or drawn on canvas are stored as portable `iui-asset://<round>/<filename>` refs so drafts sync cleanly between desktop and phone.
