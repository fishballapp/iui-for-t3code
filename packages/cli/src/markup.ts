import fs from 'node:fs';
import path from 'node:path';
import { parseTagAttrs, TAG_OPEN_RE } from './assets';
import { getKitCss, getKitJs } from './kit-assets';

const SHARED_ATTRS = new Set(['name', 'label', 'hint', 'value', 'required', 'note']);
const GLOBAL_HTML_ATTRS = new Set([
  'id',
  'class',
  'style',
  'hidden',
  'title',
  'slot',
  'tabindex',
  'role',
  'dir',
  'lang',
]);

type CoreTagSpec = {
  readonly needsName: boolean;
  readonly attrs: ReadonlySet<string>;
};

export const CORE_TAG_SPECS: Readonly<Record<string, CoreTagSpec>> = {
  'ui-choice': {
    needsName: true,
    attrs: new Set([...SHARED_ATTRS, 'options', 'multi', 'other']),
  },
  'ui-option': {
    needsName: false,
    attrs: new Set(['value', 'recommended']),
  },
  'ui-triage': {
    needsName: true,
    attrs: new Set([...SHARED_ATTRS, 'options']),
  },
  'ui-item': {
    needsName: false,
    attrs: new Set(['value', 'verdict']),
  },
  'ui-range': {
    needsName: true,
    attrs: new Set([...SHARED_ATTRS, 'min', 'max', 'step', 'unit', 'left', 'right']),
  },
  'ui-text': {
    needsName: true,
    attrs: new Set([...SHARED_ATTRS, 'rows', 'placeholder']),
  },
  'ui-canvas': {
    needsName: true,
    attrs: new Set([...SHARED_ATTRS, 'src', 'height']),
  },
  'ui-submit': {
    needsName: false,
    attrs: new Set(['label']),
  },
};

export const validateBodyHtml = (
  bodyHtml: string,
): { readonly errors: readonly string[]; readonly hasSubmit: boolean } => {
  const errors: string[] = [];
  const seenNames = new Map<string, string>();
  let hasSubmit = false;

  const cleaned = bodyHtml
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<(script|style|template|pre|code)\b[\s\S]*?<\/\1>/giu, '');

  const tagRe = new RegExp(TAG_OPEN_RE.source, 'giu');
  for (let match = tagRe.exec(cleaned); match !== null; match = tagRe.exec(cleaned)) {
    const rawTag = match[1];
    if (rawTag === undefined) continue;
    const tag = rawTag.toLowerCase();
    const attrs = parseTagAttrs(match[2] ?? '');
    const attrMap = new Map(attrs.map(attr => [attr.name, attr.value]));

    if (tag === 'ui-submit') {
      hasSubmit = true;
    }

    if (tag.startsWith('ui-')) {
      const spec = CORE_TAG_SPECS[tag];
      if (spec === undefined) {
        errors.push(
          `Unknown core tag <${tag}>. Valid core tags: ${Object.keys(CORE_TAG_SPECS).join(', ')}`,
        );
        continue;
      }
      for (const attr of attrs) {
        if (
          spec.attrs.has(attr.name) ||
          GLOBAL_HTML_ATTRS.has(attr.name) ||
          attr.name.startsWith('data-') ||
          attr.name.startsWith('aria-')
        ) {
          continue;
        }
        errors.push(`Unknown attribute "${attr.name}" on <${tag}>.`);
      }
      if (spec.needsName) {
        const name = (attrMap.get('name') ?? '').trim();
        if (!name) {
          errors.push(`<${tag}> is missing required "name" attribute.`);
        } else if (seenNames.has(name)) {
          errors.push(
            `Duplicate field name "${name}" (used on <${seenNames.get(name)}> and <${tag}>).`,
          );
        } else {
          seenNames.set(name, tag);
        }
      }
    } else if (tag.includes('-')) {
      const name = (attrMap.get('name') ?? '').trim();
      if (name) {
        if (seenNames.has(name)) {
          errors.push(
            `Duplicate field name "${name}" (used on <${seenNames.get(name)}> and <${tag}>).`,
          );
        } else {
          seenNames.set(name, tag);
        }
      }
    }
  }

  return { errors, hasSubmit };
};

export const loadExtensions = (
  usePaths: readonly string[] = [],
): { readonly css: string; readonly js: string } => {
  const cssParts: string[] = [];
  const jsParts: string[] = [];

  for (const rawPath of usePaths) {
    if (/^https?:/iu.test(rawPath)) {
      throw new Error(`--use accepts local paths only, not URLs: ${rawPath}`);
    }
    const resolved = path.resolve(rawPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`--use path not found: ${rawPath}`);
    }
    const stat = fs.statSync(resolved);
    const files: Array<{ kind: 'css' | 'js'; file: string }> = [];
    if (stat.isDirectory()) {
      const entries = fs
        .readdirSync(resolved, { withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => entry.name)
        .toSorted();
      for (const name of entries) {
        if (name.endsWith('.css')) files.push({ kind: 'css', file: path.join(resolved, name) });
      }
      for (const name of entries) {
        if (name.endsWith('.js') || name.endsWith('.mjs')) {
          files.push({ kind: 'js', file: path.join(resolved, name) });
        }
      }
    } else if (resolved.endsWith('.css')) {
      files.push({ kind: 'css', file: resolved });
    } else if (resolved.endsWith('.js') || resolved.endsWith('.mjs')) {
      files.push({ kind: 'js', file: resolved });
    } else {
      throw new Error(`--use expects a .css, .js, or directory: ${rawPath}`);
    }

    for (const item of files) {
      const text = fs.readFileSync(item.file, 'utf8');
      if (item.kind === 'css') {
        cssParts.push(`/* ${path.basename(item.file)} */\n${text}`);
      } else {
        if (/T3UI\.define\(\s*['"`]ui-/iu.test(text)) {
          throw new Error(`Extension ${item.file} cannot define reserved ui-* tag.`);
        }
        jsParts.push(`/* ${path.basename(item.file)} */\n${text}`);
      }
    }
  }

  return { css: cssParts.join('\n\n'), js: jsParts.join('\n\n') };
};

export const escapeScriptJson = (obj: unknown): string =>
  JSON.stringify(obj)
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');

const escapeHtml = (str: string): string =>
  str
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;');

export type PageConfig = {
  readonly v: 1;
  readonly session: string;
  readonly round: number;
  readonly title: string;
  readonly apiBase: string;
  readonly directBase?: string;
  readonly relayBase?: string;
  readonly token: string;
  readonly machineId: string;
  readonly fullUrl: string;
};

export const buildPageHtml = ({
  title,
  bodyHtml,
  config,
  extensions = { css: '', js: '' },
  hasSubmit = false,
}: {
  readonly title: string;
  readonly bodyHtml: string;
  readonly config: PageConfig;
  readonly extensions?: { readonly css: string; readonly js: string };
  readonly hasSubmit?: boolean;
}): string => {
  const kitCss = getKitCss();
  const kitJs = getKitJs();

  const safeStyle = (css: string) => css.replace(/<\/style/giu, '<\\/style');
  const safeScript = (js: string) => js.replace(/<\/script/giu, '<\\/script');

  const finalBody = hasSubmit ? bodyHtml : `${bodyHtml}\n<ui-submit></ui-submit>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title || 'Interactive UI')}</title>
  <style>${safeStyle(kitCss)}${extensions.css ? `\n\n${safeStyle(extensions.css)}` : ''}</style>
  <script>window.__T3UI_CONFIG__ = ${escapeScriptJson(config)};</script>
  <script>${safeScript(kitJs)}</script>${
    extensions.js ? `\n  <script>${safeScript(extensions.js)}</script>` : ''
  }
</head>
<body>
  <div class="t3ui-root" id="t3ui-root">
${finalBody}
  </div>
</body>
</html>
`;
};
