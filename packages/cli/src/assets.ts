import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_IMAGE_BYTES, writeFileAtomic } from './paths';

const IMAGE_MIMES = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
  ['.avif', 'image/avif'],
]);

const ASSET_MIMES = new Map<string, string>([
  ...IMAGE_MIMES,
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
]);

const EXT_FROM_MIME = new Map<string, string>([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['image/avif', '.avif'],
]);

export const extFromImageMime = (mime: string): string =>
  EXT_FROM_MIME.get(mime.toLowerCase()) ?? '.bin';

export const mimeFromPath = (filePath: string): string | null =>
  IMAGE_MIMES.get(path.extname(filePath).toLowerCase()) ?? null;

export const inlineAssetFile = (absPath: string): string => {
  const ext = path.extname(absPath).toLowerCase();
  const mime = ASSET_MIMES.get(ext);
  if (mime === undefined) throw new Error(`Unsupported asset extension: ${absPath}`);
  if (!fs.existsSync(absPath)) throw new Error(`Asset file not found: ${absPath}`);
  const stat = fs.statSync(absPath);
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`Asset exceeds 10 MiB limit (${stat.size} bytes): ${absPath}`);
  }
  const b64 = fs.readFileSync(absPath).toString('base64');
  return `data:${mime};base64,${b64}`;
};

export const inlineImageFile = (absPath: string): string => {
  if (mimeFromPath(absPath) === null) throw new Error(`Unsupported image extension: ${absPath}`);
  return inlineAssetFile(absPath);
};

const resolveLocalAssetPath = (
  rawPath: string | undefined,
  baseDir: string | null,
): string | null => {
  if (!rawPath || /^(?:https?:|data:|blob:|mailto:|#|\/\/)/iu.test(rawPath)) return null;
  const clean = rawPath.split(/[?#]/u)[0];
  if (!clean) return null;
  if (path.isAbsolute(clean)) return clean;
  if (baseDir !== null) return path.resolve(baseDir, clean);
  return null;
};

const inlineCssUrls = (css: string, baseDir: string): string => {
  const withImports = css.replace(
    /@import\s+(?:url\()?["']?([^"')]+)["']?\)?\s*;/giu,
    (full, href: string) => {
      const abs = resolveLocalAssetPath(href.trim(), baseDir);
      if (abs === null || !fs.existsSync(abs)) return full;
      const imported = fs.readFileSync(abs, 'utf8');
      return inlineCssUrls(imported, path.dirname(abs));
    },
  );

  return withImports.replace(
    /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/giu,
    (full, dq?: string, sq?: string, bare?: string) => {
      const raw = (dq ?? sq ?? bare ?? '').trim();
      const abs = resolveLocalAssetPath(raw, baseDir);
      if (
        abs === null ||
        !ASSET_MIMES.has(path.extname(abs).toLowerCase()) ||
        !fs.existsSync(abs)
      ) {
        return full;
      }
      return `url("${inlineAssetFile(abs)}")`;
    },
  );
};

// Quote-aware HTML attribute scanner: never splits on `>` inside `"..."` or `'...'`.
export const TAG_OPEN_RE = /<([a-z][a-z0-9-]*)((?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?)\s*(\/?)>/giu;

export const parseTagAttrs = (rawAttrs: string): Array<{ name: string; value: string }> => {
  const attrs: Array<{ name: string; value: string }> = [];
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (let match = attrRe.exec(rawAttrs); match !== null; match = attrRe.exec(rawAttrs)) {
    const rawName = match[1];
    if (rawName === undefined) continue;
    attrs.push({
      name: rawName.toLowerCase(),
      value: match[2] ?? match[3] ?? match[4] ?? '',
    });
  }
  return attrs;
};

const stripScriptAttrTokens = (rawAttrs: string) => {
  const kept: string[] = [];
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  let src: string | null = null;
  let isDefer = false;
  for (let match = attrRe.exec(rawAttrs); match !== null; match = attrRe.exec(rawAttrs)) {
    const rawName = match[1];
    if (rawName === undefined) continue;
    const name = rawName.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4];
    if (name === 'src' && val !== undefined) {
      src = val;
    } else if (name === 'defer') {
      isDefer = true;
    } else if (name !== 'async') {
      kept.push(match[0]);
    }
  }
  return { src, isDefer, keptAttrs: kept.join(' ') };
};

const rewriteSrcAttrInTag = (rawAttrs: string, replacer: (val: string) => string | null): string =>
  rawAttrs.replace(
    /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu,
    (full, name: string, dq?: string, sq?: string, bare?: string) => {
      if (name.toLowerCase() !== 'src') return full;
      const val = dq ?? sq ?? bare;
      if (val === undefined) return full;
      const next = replacer(val);
      return next === null ? full : next;
    },
  );

/**
 * Inline local images, stylesheets (with url/@import), and scripts inside a standalone mockup HTML
 * file so it works cleanly inside a srcdoc iframe on any machine or phone.
 */
export const inlineMockHtmlFile = (htmlPath: string): string => {
  if (!fs.existsSync(htmlPath)) throw new Error(`HTML file not found: ${htmlPath}`);
  const stat = fs.statSync(htmlPath);
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`HTML file exceeds 10 MiB limit: ${htmlPath}`);
  }
  const baseDir = path.dirname(htmlPath);
  let html = fs.readFileSync(htmlPath, 'utf8');

  html = html.replace(
    /<style\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/style>/giu,
    (_full, attrs: string, css: string) =>
      `<style${attrs}>${inlineCssUrls(css, baseDir).replace(/<\/style/giu, '<\\/style')}</style>`,
  );

  html = html.replace(/<link\b((?:[^>"']|"[^"]*"|'[^']*')*)>/giu, (full, attrs: string) => {
    const parsed = parseTagAttrs(attrs);
    const map = new Map(parsed.map(attr => [attr.name, attr.value]));
    if ((map.get('rel') ?? '').toLowerCase() !== 'stylesheet') return full;
    const href = map.get('href');
    const abs = resolveLocalAssetPath(href, baseDir);
    if (abs === null || !fs.existsSync(abs)) return full;
    const css = inlineCssUrls(fs.readFileSync(abs, 'utf8'), path.dirname(abs));
    return `<style>${css.replace(/<\/style/giu, '<\\/style')}</style>`;
  });

  const deferredScripts: string[] = [];
  html = html.replace(
    /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>\s*<\/script>/giu,
    (full, rawAttrs: string) => {
      const { src, isDefer, keptAttrs } = stripScriptAttrTokens(rawAttrs);
      const abs = resolveLocalAssetPath(src ?? undefined, baseDir);
      if (abs === null || !fs.existsSync(abs)) return full;
      const js = fs.readFileSync(abs, 'utf8').replace(/<\/script/giu, '<\\/script');
      const tag = `<script${keptAttrs ? ` ${keptAttrs}` : ''}>${js}</script>`;
      if (isDefer) {
        deferredScripts.push(tag);
        return '';
      }
      return tag;
    },
  );
  if (deferredScripts.length > 0) {
    const joined = deferredScripts.join('\n');
    if (/<\/body>/iu.test(html)) {
      html = html.replace(/<\/body>/iu, () => `${joined}\n</body>`);
    } else {
      html = `${html}\n${joined}`;
    }
  }

  const parts = html.split(
    /(<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>)/giu,
  );
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part.replace(TAG_OPEN_RE, (full, tag: string, rawAttrs = '', selfClose: string) => {
        if (!rawAttrs) return full;
        const nextAttrs = rewriteSrcAttrInTag(rawAttrs, val => {
          const abs = resolveLocalAssetPath(val, baseDir);
          if (abs === null || mimeFromPath(abs) === null || !fs.existsSync(abs)) return null;
          return `src="${inlineImageFile(abs)}"`;
        });
        return `<${tag}${nextAttrs}${selfClose}>`;
      });
    })
    .join('');
};

/**
 * Rewrite local `src` attributes in body HTML (skipping comments, script, style, data-src):
 * - Image files on any element -> data:<mime>;base64,...
 * - .html/.htm files on any element -> data-t3ui-html-b64="<base64>" data-t3ui-src-name="<basename>"
 */
export const inlineBodyAssets = (bodyHtml: string, baseDir: string | null = null): string => {
  const parts = bodyHtml.split(
    /(<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>)/giu,
  );
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part.replace(TAG_OPEN_RE, (full, tag: string, rawAttrs = '', selfClose: string) => {
        if (!rawAttrs) return full;
        const nextAttrs = rewriteSrcAttrInTag(rawAttrs, val => {
          const abs = resolveLocalAssetPath(val, baseDir);
          if (abs === null) return null;
          const ext = path.extname(abs).toLowerCase();
          if (IMAGE_MIMES.has(ext)) {
            return `src="${inlineImageFile(abs)}"`;
          }
          if (ext === '.html' || ext === '.htm') {
            const inlinedHtml = inlineMockHtmlFile(abs);
            const b64 = Buffer.from(inlinedHtml, 'utf8').toString('base64');
            const safeName = path.basename(abs).replace(/"/gu, '&quot;');
            return `data-t3ui-html-b64="${b64}" data-t3ui-src-name="${safeName}"`;
          }
          return null;
        });
        return `<${tag}${nextAttrs}${selfClose}>`;
      });
    })
    .join('');
};

/**
 * Extract every `data:image/*;base64,...` string in a value tree to `assetsDir/<hint>-<hash>.<ext>`,
 * replacing it with either its absolute disk path (for `result.json`) or a portable
 * `t3ui-asset://<round>/<filename>` reference (for cross-device drafts).
 */
export const extractDataImages = (
  value: unknown,
  assetsDir: string,
  options: { readonly prefix?: string; readonly portableRound?: number } = {},
): { readonly value: unknown; readonly extracted: readonly string[] } => {
  const prefix = options.prefix ?? 'img';
  const extracted: string[] = [];

  const walk = (node: unknown, keyHint: string): unknown => {
    if (typeof node === 'string') {
      const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/iu.exec(node);
      if (match === null) return node;
      const mime = match[1]?.toLowerCase() ?? 'image/png';
      const encoded = match[2] ?? '';
      const raw = Buffer.from(encoded.replace(/\s+/gu, ''), 'base64');
      if (raw.length > MAX_IMAGE_BYTES) {
        throw new Error(`Extracted image exceeds 10 MiB limit (${raw.length} bytes).`);
      }
      const safeHint =
        (keyHint || prefix)
          .replace(/[^a-z0-9_-]+/giu, '-')
          .replace(/^-+|-+$/gu, '')
          .slice(0, 32) || prefix;
      const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
      const ext = extFromImageMime(mime);
      const filename = `${safeHint}-${digest}${ext}`;
      const absPath = path.join(assetsDir, filename);
      if (!fs.existsSync(absPath)) {
        writeFileAtomic(absPath, raw, 0o600);
      }
      extracted.push(absPath);
      if (options.portableRound !== undefined) {
        return `t3ui-asset://${options.portableRound}/${encodeURIComponent(filename)}`;
      }
      return absPath;
    }
    if (Array.isArray(node)) {
      return node.map((item, idx) => walk(item, `${keyHint || prefix}-${idx}`));
    }
    if (node !== null && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = walk(v, k);
      }
      return out;
    }
    return node;
  };

  return { value: walk(value, prefix), extracted };
};
