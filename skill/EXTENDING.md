# Extending `iui-for-t3code`

Load local domain components with repeatable `--use <file-or-dir>`:

```sh
iui-for-t3code render body.html --title "Copy review" --use /path/to/components
```

- Directories load top-level `.css` files then `.js`/`.mjs` files in lexicographic order.
- Local paths only (no URLs, no manifests). Extension code runs inside the rendered page with that session's token — load only trusted local files.

## `window.T3UI` API

```js
T3UI.define(tag, { attrs, mount(el, field) }) // register a custom element
T3UI.field({ name, el, restore, validate })   // low-level field without a custom tag
T3UI.set(name, value)                         // one-off widget; auto-registers
T3UI.get(name)                                // read current value of any field
T3UI.on('change', ({ name, value, state }) => {}) // live updates; returns unsubscribe()
T3UI.submitLabel(stringOrFn)                  // string or (state) => string
```

There is no `T3UI.submit()`. Only the user submits.

## `T3UI.define(tag, spec)` contract

- **Namespace:** `ui-*` is reserved for core. Defining a duplicate tag throws and shows a red validation strip.
- **Light DOM:** core mounts once after `DOMContentLoaded` (children are parsed) and renders the shared field shell (`label`, `hint`, `required`, optional `note`, inline error). Put your UI inside `field.content`; read original children from `field.origChildren`.
- **Optional `name`:** omit `name` on an element for a display-only component (`field.name === null`, excluded from `answers`/`untouched`/`unanswered`, still receives `field.onLock`).
- **Attributes:** list component-specific attributes in `attrs` so unknown attributes trigger a dev validation strip in `html_preview`. Shared attributes (`name`, `label`, `hint`, `value`, `required`, `note`) are always allowed.

### `field` handle

- `field.name`, `field.el`, `field.content`, `field.origChildren`, `field.locked`
- `field.attr(k)` — read attribute on host element
- `field.get()` / `field.set(val)` — `field.set()` called during `mount()` or `restore()` does **not** mark the field as touched or trigger a draft save. Values may contain `Blob`, `HTMLCanvasElement`, or `data:image/*` at any depth; the daemon writes them to disk and replaces them with absolute paths on submit.
- `field.note(key, text?)` — get or set `notes[name]` (pass `key = ''`) or keyed sub-notes `notes["name.key"]` (omit `text` to read; persisted across drafts and reloads).
- `field.setInternal(data)` / `field.getInternal()` — draft-only state (not included in `result.json`), useful for restoring editable internal structures.
- `field.restore = (value, { fromDraft, fromPrevRound, internal, notes }) => {}` — restore UI from draft, previous round, or `T3UI.set()`.
- `field.validate = (value) => string | null` — non-blocking validation message shown on submit.
- `field.onLock = (locked) => {}` — disable editing when a round is submitted or superseded.
- `field.serializeForSubmit = async () => value` — optional lazy serializer run only on submit (e.g. exporting a PNG).

### Restore precedence

1. Current round's saved draft (including `null` for cleared fields)
2. Explicit `value` attribute in the new HTML (starts `untouched`)
3. Previous round's answer for the same `name` (starts `untouched`; discard invalid/stale entries in `restore`)
4. Empty

## Shared CSS & local assets

- Use T3's `:root` theme variables directly (`--background`, `--foreground`, `--card`, `--secondary`, `--border`, `--ring`, `--primary`, `--accent`, `--destructive`, `--warning`, `--success`, `--radius`, `--font-sans`, `--font-mono`).
- Core exposes `--ui-gap`, `--ui-tap` (44px) and utility classes `.ui-btn`, `.ui-pill`, `.ui-row`, `.ui-grid`, `.ui-muted`.
- `iui-for-t3code render` inlines local `src` attributes on any element:
  - Images (`.png`, `.jpg`, `.webp`, `.gif`, `.svg`) become `data:` URIs.
  - `.html`/`.htm` files (with their local CSS/JS/images inlined) are stored as UTF-8 base64 in `data-t3ui-html-b64` (with `data-t3ui-src-name`), ready to decode and assign to an `<iframe srcdoc>`.
