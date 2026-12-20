import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createStreamAssembler,
  decodeTunnelToRelayFrame,
  encodeRequestFrames,
  encodeTunnelToDaemonFrame,
} from '@iui-for-t3code/protocol/relay';
import * as Option from 'effect/Option';
import { build } from 'tsdown';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { extractDataImages, inlineBodyAssets } from './assets';
import { normalizeHttpBaseUrl, redactTokenForDisplay, resolveRuntimeConfig } from './config';
import { validateBodyHtml } from './markup';
import { createRelayClient } from './relay-client';
import { createRoundHandler } from './round-handler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(__dirname, '..');

let builtBinDir = '';
let builtBinPath = '';

beforeAll(async () => {
  builtBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iui-for-t3code-bin-'));
  await build({
    cwd: PACKAGE_DIR,
    config: path.join(PACKAGE_DIR, 'tsdown.config.ts'),
    outDir: builtBinDir,
    logLevel: 'silent',
  });
  builtBinPath = path.join(builtBinDir, 'bin.mjs');
}, 60_000);

afterAll(() => {
  if (builtBinDir) fs.rmSync(builtBinDir, { recursive: true, force: true });
});

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iui-for-t3code-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('validateBodyHtml', () => {
  it('rejects unknown core tags, unknown attributes, missing names, and duplicate names', () => {
    expect(validateBodyHtml('<ui-bogus name="x"></ui-bogus>').errors[0]).toMatch(
      /Unknown core tag/u,
    );
    expect(validateBodyHtml('<ui-text name="x" bogus="1"></ui-text>').errors[0]).toMatch(
      /Unknown attribute "bogus"/u,
    );
    expect(validateBodyHtml('<ui-choice options="a,b"></ui-choice>').errors[0]).toMatch(
      /missing required "name"/u,
    );
    expect(
      validateBodyHtml('<ui-text name="dup"></ui-text><ui-range name="dup"></ui-range>').errors[0],
    ).toMatch(/Duplicate field name "dup"/u);
  });

  it('handles quoted > characters inside attributes and detects <ui-submit> or IUI.submit', () => {
    const res = validateBodyHtml(
      '<ui-text name="ret" label="Retention > 30 days" value="Age > 18"></ui-text><ui-submit no-message label="Ship" placeholder="Extra"></ui-submit>',
    );
    expect(res.errors).toEqual([]);
    expect(res.hasSubmit).toBe(true);
    expect(res.hasProgrammaticSubmit).toBe(false);

    const bespoke = validateBodyHtml(
      '<button id="go">Ship</button><script>go.onclick = () => IUI?.submit({ ok: true });</script>',
    );
    expect(bespoke.errors).toEqual([]);
    expect(bespoke.hasSubmit).toBe(false);
    expect(bespoke.hasProgrammaticSubmit).toBe(true);

    const commentedOnly = validateBodyHtml(
      '<p>Mention IUI.submit in prose</p><!-- IUI.submit() --><script>// IUI.submit()</script>',
    );
    expect(commentedOnly.hasSubmit).toBe(false);
    expect(commentedOnly.hasProgrammaticSubmit).toBe(false);

    const destructured = validateBodyHtml(
      '<script>const { submit } = window.IUI; btn.onclick = () => submit({});</script>',
    );
    expect(destructured.hasProgrammaticSubmit).toBe(true);

    const templated = validateBodyHtml('<template><ui-submit></ui-submit></template>');
    expect(templated.hasSubmit).toBe(true);
  });
});

describe('asset inlining and extraction', () => {
  it('inlines local PNG and standalone HTML mockups and extracts portable draft refs', () => {
    const dir = makeTempDir();
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    );
    const pngPath = path.join(dir, 'pic.png');
    fs.writeFileSync(pngPath, pngBytes);
    const mockPath = path.join(dir, 'mock.html');
    fs.writeFileSync(mockPath, '<!doctype html><html><body><img src="pic.png" /></body></html>');

    const inlined = inlineBodyAssets(
      '<ui-canvas name="c" src="pic.png"></ui-canvas><design-mock src="mock.html"></design-mock>',
      dir,
    );
    expect(inlined).toContain('src="data:image/png;base64,');
    expect(inlined).toContain('data-iui-html-b64="');
    expect(inlined).toContain('data-iui-src-name="mock.html"');

    const assetsDir = path.join(dir, 'extracted');
    const dataUrl = `data:image/png;base64,${pngBytes.toString('base64')}`;
    const portable = extractDataImages({ bg: dataUrl }, assetsDir, {
      prefix: 'draft',
      portableRound: 2,
    });
    expect(portable.extracted).toHaveLength(1);
    expect((portable.value as { bg: string }).bg).toMatch(
      /^iui-asset:\/\/2\/bg-[a-f0-9]{12}\.png$/u,
    );

    const disk = extractDataImages({ image: dataUrl }, assetsDir, { prefix: 'img' });
    expect((disk.value as { image: string }).image).toBe(
      path.join(assetsDir, path.basename(disk.extracted[0]!)),
    );
  });
});

describe('config resolution and redaction', () => {
  it('normalizes URLs, defaults relayUrl when token is set, and redacts tokens', () => {
    expect(normalizeHttpBaseUrl('https://relay.example.com///', 'relay-url')).toBe(
      'https://relay.example.com',
    );
    expect(() => normalizeHttpBaseUrl('ftp://bad.example.com', 'relay-url')).toThrow(
      /http: or https:/u,
    );

    const resolved = resolveRuntimeConfig(
      { publicUrl: 'https://devbox.example.ts.net/', relayToken: 'secret-value-1234' },
      {},
    );
    expect(resolved.publicUrl).toBe('https://devbox.example.ts.net');
    expect(resolved.publicHost).toBe('devbox.example.ts.net');
    expect(resolved.relayUrl).toBe('https://iui-for-t3code.fsh.ba');
    expect(resolved.relayEnabled).toBe(true);
    expect(redactTokenForDisplay(resolved.relayToken)).toMatch(
      /^configured \(sha256:[a-f0-9]{8}\)$/u,
    );
  });
});

describe('CLI render, config, daemon, and submit lifecycle', () => {
  it('renders a round, configures publicUrl + relay, submits via POST body token, wakes t3, and reads result', async () => {
    const home = makeTempDir();
    const port = 43000 + Math.floor(Math.random() * 10000);
    const mockT3Log = path.join(home, 'mock-t3.log');
    const mockT3Bin = path.join(home, 'mock-t3');
    fs.writeFileSync(
      mockT3Bin,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(mockT3Log)}\nexit 0\n`,
      { mode: 0o755 },
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      IUI_FOR_T3CODE_HOME: home,
      IUI_FOR_T3CODE_PORT: String(port),
      T3CODE_CLI_PATH: mockT3Bin,
      T3CODE_THREAD_ID: 'thread-unit-1',
    };

    const runCli = (args: string[], input?: string) =>
      spawnSync(process.execPath, [builtBinPath, ...args], {
        env,
        input,
        encoding: 'utf8',
      });

    cleanups.push(() => {
      runCli(['stop']);
    });

    const cfgSet = runCli(['config', 'set', 'public-url', 'https://devbox.example.ts.net']);
    expect(cfgSet.status).toBe(0);

    const missingSubmitRes = runCli(
      ['render', '-', '--title', 'Missing Submit'],
      '<ui-choice name="pick" options="a=Alpha,b=Beta"></ui-choice>',
    );
    expect(missingSubmitRes.status).toBe(1);
    expect(missingSubmitRes.stderr).toMatch(/Page has no way to submit/u);

    const bespokeRes = runCli(
      ['render', '-', '--title', 'Bespoke Round'],
      '<button id="go">Go</button><script>go.onclick = () => IUI.submit({ pick: "a" });</script>',
    );
    expect(bespokeRes.status).toBe(0);
    const bespokeInfo = JSON.parse(bespokeRes.stdout) as { path: string };
    const bespokeHtml = fs.readFileSync(bespokeInfo.path, 'utf8');
    const bespokeBody = bespokeHtml.split('<body>')[1] ?? '';
    expect(bespokeBody).not.toContain('<ui-submit');

    const renderRes = runCli(
      ['render', '-', '--title', 'Unit Round'],
      '<ui-choice name="pick" options="a=Alpha,b=Beta"></ui-choice><ui-submit></ui-submit>',
    );
    expect(renderRes.status).toBe(0);
    const info = JSON.parse(renderRes.stdout) as {
      session: string;
      round: number;
      path: string;
      directBase?: string;
    };
    expect(info.round).toBe(1);
    expect(info.directBase).toBe('https://devbox.example.ts.net');

    const pageHtml = fs.readFileSync(info.path, 'utf8');
    const configMatch = /window\.__IUI_CONFIG__ = (\{.*?\});/u.exec(pageHtml);
    if (!configMatch?.[1]) throw new Error('Missing embedded config');
    const pageConfig = JSON.parse(configMatch[1]) as { token: string; machineId: string };

    // Verify configured Tailscale Host header is accepted while unknown hosts are rejected.
    const hostCheck = (hostHeader: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/health',
            method: 'GET',
            headers: { Host: hostHeader },
          },
          res => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end();
      });
    expect(await hostCheck('devbox.example.ts.net')).toBe(200);
    expect(await hostCheck('evil.example.com')).toBe(403);

    // Submit with token in POST JSON body (no token in query string).
    const submitRes = await fetch(
      `http://127.0.0.1:${port}/sessions/${info.session}/rounds/1/submit`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({
          token: pageConfig.token,
          answers: { pick: 'b' },
          notes: {},
          message: 'ship it',
          untouched: [],
          unanswered: [],
          invalid: {},
        }),
      },
    );
    expect(submitRes.status).toBe(200);
    const submitJson = (await submitRes.json()) as { ok: boolean; notified: boolean };
    expect(submitJson.ok).toBe(true);
    expect(submitJson.notified).toBe(true);

    const readRes = runCli(['read', info.session]);
    expect(readRes.status).toBe(0);
    const readJson = JSON.parse(readRes.stdout) as { answers: { pick: string }; message: string };
    expect(readJson.answers.pick).toBe('b');
    expect(readJson.message).toBe('ship it');

    const wakeLog = fs.readFileSync(mockT3Log, 'utf8');
    expect(wakeLog).toContain(`thread send thread-unit-1 [iui-for-t3code ${info.session} round 1]`);
  });

  it('wakes t3 cleanly even after the directory that started the daemon is deleted', async () => {
    const home = makeTempDir();
    const ephemeralWorktree = makeTempDir();
    const port = 43000 + Math.floor(Math.random() * 10000);
    const mockT3CwdLog = path.join(home, 'mock-t3-cwd.log');
    const mockT3Bin = path.join(home, 'mock-t3');
    fs.writeFileSync(
      mockT3Bin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e 'require("node:fs").writeFileSync(process.argv[1], process.cwd())' ${JSON.stringify(mockT3CwdLog)}\n`,
      { mode: 0o755 },
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      IUI_FOR_T3CODE_HOME: home,
      IUI_FOR_T3CODE_PORT: String(port),
      T3CODE_CLI_PATH: mockT3Bin,
      T3CODE_THREAD_ID: 'thread-deleted-cwd',
    };

    const runCli = (args: string[], opts: { input?: string; cwd?: string } = {}) =>
      spawnSync(process.execPath, [builtBinPath, ...args], {
        env,
        cwd: opts.cwd,
        input: opts.input,
        encoding: 'utf8',
      });

    cleanups.push(() => {
      runCli(['stop']);
    });

    const renderRes = runCli(['render', '-', '--title', 'Deleted Worktree Round'], {
      cwd: ephemeralWorktree,
      input: '<ui-text name="note"></ui-text><ui-submit></ui-submit>',
    });
    expect(renderRes.status).toBe(0);
    const info = JSON.parse(renderRes.stdout) as { session: string; path: string };

    // Remove the worktree that originally spawned the daemon before the user submits.
    fs.rmSync(ephemeralWorktree, { recursive: true, force: true });

    const pageHtml = fs.readFileSync(info.path, 'utf8');
    const configMatch = /window\.__IUI_CONFIG__ = (\{.*?\});/u.exec(pageHtml);
    if (!configMatch?.[1]) throw new Error('Missing embedded config');
    const pageConfig = JSON.parse(configMatch[1]) as { token: string };

    const submitRes = await fetch(
      `http://127.0.0.1:${port}/sessions/${info.session}/rounds/1/submit`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({
          token: pageConfig.token,
          answers: { note: 'still wakes' },
          notes: {},
          message: '',
          untouched: [],
          unanswered: [],
          invalid: {},
        }),
      },
    );
    expect(submitRes.status).toBe(200);
    const submitJson = (await submitRes.json()) as {
      ok: boolean;
      notified: boolean;
      notifyError?: string;
    };
    expect(submitJson.ok).toBe(true);
    expect(submitJson.notifyError).toBeUndefined();
    expect(submitJson.notified).toBe(true);

    const wakeCwd = fs.readFileSync(mockT3CwdLog, 'utf8').trim();
    expect(fs.realpathSync(wakeCwd)).toBe(fs.realpathSync(home));
  });

  it('persists notifyError in result.json on wake failure and clears it once a retry succeeds', async () => {
    const home = makeTempDir();
    const prevHome = process.env.IUI_FOR_T3CODE_HOME;
    process.env.IUI_FOR_T3CODE_HOME = home;
    cleanups.push(() => {
      if (prevHome === undefined) {
        delete process.env.IUI_FOR_T3CODE_HOME;
      } else {
        process.env.IUI_FOR_T3CODE_HOME = prevHome;
      }
    });

    const failOnceMarker = path.join(home, 'fail-once');
    fs.writeFileSync(failOnceMarker, '1');
    const mockT3Bin = path.join(home, 'flaky-t3');
    fs.writeFileSync(
      mockT3Bin,
      `#!/bin/sh\nif [ -f ${JSON.stringify(failOnceMarker)} ]; then\n  rm -f ${JSON.stringify(failOnceMarker)}\n  echo "t3 server temporarily unavailable" >&2\n  exit 1\nfi\nexit 0\n`,
      { mode: 0o755 },
    );

    const sessionId = 'bead1234';
    const token = 'session-secret-token-retry';
    const sessionDir = path.join(home, 'sessions', sessionId);
    const roundDir = path.join(sessionDir, 'rounds', '1');
    fs.mkdirSync(roundDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'meta.json'),
      JSON.stringify({
        session: sessionId,
        title: 'Flaky Wake Test',
        threadId: 'thread-flaky-1',
        t3CliPath: mockT3Bin,
        t3Env: {},
        token,
        latestRound: 1,
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      }),
    );

    const handler = createRoundHandler({
      port: 4180,
      machineId: '0123456789abcdef0123456789abcdef',
      versionHash: 'v1',
      configHash: 'c1',
      cliInvocation: 'iui-for-t3code',
      getRelayState: () => ({ enabled: false, connected: false, url: null, lastError: null }),
      getExtraConnectOrigins: () => [],
    });

    const submitPayload = new TextEncoder().encode(
      JSON.stringify({
        token,
        answers: { ok: true },
        notes: {},
        message: '',
        untouched: [],
        unanswered: [],
        invalid: {},
      }),
    );

    const firstSubmit = await handler.handle({
      method: 'POST',
      path: `/sessions/${sessionId}/rounds/1/submit`,
      query: '',
      body: submitPayload,
      isLocal: true,
    });
    expect(firstSubmit.status).toBe(200);
    const firstJson = JSON.parse(new TextDecoder().decode(firstSubmit.body)) as {
      ok: boolean;
      notified: boolean;
      notifyError?: string;
    };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.notified).toBe(false);
    expect(firstJson.notifyError).toContain('t3 server temporarily unavailable');

    const failedResultOnDisk = JSON.parse(
      fs.readFileSync(path.join(roundDir, 'result.json'), 'utf8'),
    ) as { notified: boolean; notifyError?: string };
    expect(failedResultOnDisk.notified).toBe(false);
    expect(failedResultOnDisk.notifyError).toContain('t3 server temporarily unavailable');

    const retrySubmit = await handler.handle({
      method: 'POST',
      path: `/sessions/${sessionId}/rounds/1/submit`,
      query: '',
      body: submitPayload,
      isLocal: true,
    });
    expect(retrySubmit.status).toBe(200);
    const retryJson = JSON.parse(new TextDecoder().decode(retrySubmit.body)) as {
      ok: boolean;
      alreadySubmitted: boolean;
      notified: boolean;
      notifyError?: string;
    };
    expect(retryJson.ok).toBe(true);
    expect(retryJson.alreadySubmitted).toBe(true);
    expect(retryJson.notified).toBe(true);
    expect(retryJson.notifyError).toBeUndefined();

    const retriedResultOnDisk = JSON.parse(
      fs.readFileSync(path.join(roundDir, 'result.json'), 'utf8'),
    ) as { notified: boolean; notifyError?: string };
    expect(retriedResultOnDisk.notified).toBe(true);
    expect(retriedResultOnDisk.notifyError).toBeUndefined();
  });

  it('round-handler blocks /full over non-local tunnel and serves portable asset refs over POST', async () => {
    const home = makeTempDir();
    const prevHome = process.env.IUI_FOR_T3CODE_HOME;
    process.env.IUI_FOR_T3CODE_HOME = home;
    cleanups.push(() => {
      if (prevHome === undefined) {
        delete process.env.IUI_FOR_T3CODE_HOME;
      } else {
        process.env.IUI_FOR_T3CODE_HOME = prevHome;
      }
    });

    const sessionId = 'abcd1234';
    const token = 'session-secret-token-xyz';
    const sessionDir = path.join(home, 'sessions', sessionId);
    const roundDir = path.join(sessionDir, 'rounds', '1');
    fs.mkdirSync(roundDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'meta.json'),
      JSON.stringify({
        session: sessionId,
        title: 'Test',
        threadId: '',
        t3CliPath: '',
        t3Env: {},
        token,
        latestRound: 1,
        createdAt: '2026-12-19T00:00:00Z',
        updatedAt: '2026-12-19T00:00:00Z',
      }),
    );
    fs.writeFileSync(path.join(roundDir, 'page.html'), '<html></html>');

    const handler = createRoundHandler({
      port: 4180,
      machineId: '0123456789abcdef0123456789abcdef',
      versionHash: 'v1',
      configHash: 'c1',
      cliInvocation: 'iui-for-t3code',
      getRelayState: () => ({ enabled: false, connected: false, url: null, lastError: null }),
      getExtraConnectOrigins: () => [],
    });

    const blockedFull = await handler.handle({
      method: 'GET',
      path: `/full/${sessionId}/1`,
      query: `?token=${token}`,
      body: new Uint8Array(0),
      isLocal: false,
    });
    expect(blockedFull.status).toBe(404);

    // Draft with embedded PNG data URL stores portable iui-asset://1/... ref and serves it via POST.
    const pngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    const draftRes = await handler.handle({
      method: 'POST',
      path: `/sessions/${sessionId}/rounds/1/draft`,
      query: '',
      body: new TextEncoder().encode(
        JSON.stringify({
          token,
          baseRev: 0,
          answers: {},
          notes: {},
          message: '',
          touched: ['canvas'],
          untouched: [],
          internal: { canvas: { uploadedBg: `data:image/png;base64,${pngB64}` } },
        }),
      ),
      isLocal: false,
    });
    expect(draftRes.status).toBe(200);

    const stateRes = await handler.handle({
      method: 'POST',
      path: `/sessions/${sessionId}/rounds/1/state`,
      query: '',
      body: new TextEncoder().encode(JSON.stringify({ token })),
      isLocal: false,
    });
    const stateJson = JSON.parse(new TextDecoder().decode(stateRes.body)) as {
      draft: { internal: { canvas: { uploadedBg: string } } };
    };
    const assetRef = stateJson.draft.internal.canvas.uploadedBg;
    expect(assetRef).toMatch(/^iui-asset:\/\/1\/uploadedBg-[a-f0-9]{12}\.png$/u);

    const filename = assetRef.split('/').at(-1)!;
    const assetRes = await handler.handle({
      method: 'POST',
      path: `/sessions/${sessionId}/rounds/1/assets/${filename}`,
      query: '',
      body: new TextEncoder().encode(JSON.stringify({ token })),
      isLocal: false,
    });
    expect(assetRes.status).toBe(200);
    expect(assetRes.contentType).toBe('image/png');
    expect(Buffer.from(assetRes.body).toString('base64')).toBe(pngB64);

    // Non-local session requests reject query-string tokens and dot-segment asset names.
    const queryTokenRejected = await handler.handle({
      method: 'GET',
      path: `/sessions/${sessionId}/rounds/1/assets/${filename}`,
      query: `?token=${token}`,
      body: new Uint8Array(0),
      isLocal: false,
    });
    expect(queryTokenRejected.status).toBe(401);

    const dotAssetRejected = await handler.handle({
      method: 'POST',
      path: `/sessions/${sessionId}/rounds/1/assets/.`,
      query: '',
      body: new TextEncoder().encode(JSON.stringify({ token })),
      isLocal: false,
    });
    expect(dotAssetRejected.status).toBe(401);

    // SVG assets are downgraded to application/octet-stream with attachment disposition.
    const svgPath = path.join(roundDir, 'assets', 'vector.svg');
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const svgRes = await handler.handle({
      method: 'POST',
      path: `/sessions/${sessionId}/rounds/1/assets/vector.svg`,
      query: '',
      body: new TextEncoder().encode(JSON.stringify({ token })),
      isLocal: false,
    });
    expect(svgRes.status).toBe(200);
    expect(svgRes.contentType).toBe('application/octet-stream');
    expect(svgRes.extraHeaders?.['Content-Disposition']).toBe('attachment');

    // Ensure protocol client chunking helpers interoperate cleanly with createRelayClient exports.
    expect(typeof createRelayClient).toBe('function');
    const reqFrames = encodeRequestFrames({
      id: 'id-1',
      method: 'GET',
      path: '/health',
      query: '',
      body: new Uint8Array(0),
    });
    expect(encodeTunnelToDaemonFrame(reqFrames[0]!)).toContain('"type":"req"');
    const assem = createStreamAssembler<string>();
    expect(assem.end('missing').kind).toBe('error');
    expect(Option.isNone(decodeTunnelToRelayFrame('{bad'))).toBe(true);
  });
});
