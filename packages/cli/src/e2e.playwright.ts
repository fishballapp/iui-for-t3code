#!/usr/bin/env node
/**
 * Real-browser Playwright E2E test covering:
 * 1. Sandboxed T3 Code iframe (`sandbox="allow-scripts allow-forms"`) talking to localhost daemon
 * 2. Phone/remote flow through a live Cloudflare Worker + MachineRelay Durable Object (Miniflare)
 *    including draft autosave, `<ui-canvas>` PNG submission, and `t3 thread send` wake
 * 3. Wrong-machine localhost failing over automatically to the live Relay Worker
 * 4. Host-offline `503` UI state + Copy answers fallback + native `window.t3.submit` fallback
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(__dirname, '../../..');
const WORKER_ROOT = path.join(PROJECT_ROOT, 'apps/worker-relay');
const BUILT_BIN_PATH = path.join(PACKAGE_DIR, 'dist/bin.mjs');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'iui-for-t3code-e2e-'));
const TEST_PORT = 44000 + Math.floor(Math.random() * 8000);
const MOCK_T3_LOG = path.join(TEST_HOME, 'mock-t3.log');
const MOCK_T3_CLI = path.join(TEST_HOME, 'mock-t3');
const RELAY_SECRET = 'e2e-relay-secret-token-999';

fs.writeFileSync(
  MOCK_T3_CLI,
  `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(MOCK_T3_LOG)}\nexit 0\n`,
  { mode: 0o755 },
);

const escapeScriptJson = (obj: unknown): string => JSON.stringify(obj).replace(/</gu, '\\u003c');

const runCli = (args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string } = {}) =>
  spawnSync(process.execPath, [BUILT_BIN_PATH, ...args], {
    env: {
      ...process.env,
      IUI_FOR_T3CODE_HOME: TEST_HOME,
      IUI_FOR_T3CODE_PORT: String(TEST_PORT),
      T3CODE_CLI_PATH: MOCK_T3_CLI,
      T3CODE_THREAD_ID: 'thread-e2e-relay',
      ...(opts.env ?? {}),
    },
    input: opts.input,
    encoding: 'utf8',
  });

const mountInT3Sandbox = async (
  page: import('playwright').Page,
  pageHtml: string,
  opts: { injectNativeT3Submit?: boolean } = {},
) => {
  const nativeShim = opts.injectNativeT3Submit
    ? `<script>window.__nativeSubmitted = null; window.t3 = { submit: async (v, o) => { window.__nativeSubmitted = { value: v, opts: o }; } };</script>`
    : '';
  const injectedHtml = nativeShim ? pageHtml.replace('<head>', `<head>${nativeShim}`) : pageHtml;
  const hostHtml = `<!doctype html><html><head><style>
    html,body{margin:0;padding:0}
    iframe{display:block;width:728px;height:2800px;border:0}
  </style></head><body>
    <iframe id="t3" sandbox="allow-scripts allow-forms" allow="fullscreen"></iframe>
    <script>
      document.getElementById('t3').srcdoc = ${escapeScriptJson(injectedHtml)};
    </script>
  </body></html>`;
  await page.setContent(hostHtml);
  const frameEl = await page.waitForSelector('#t3');
  const frame = await frameEl.contentFrame();
  if (!frame) throw new Error('Could not attach to sandboxed iframe');
  await frame.waitForSelector('.iui-root');
  return frame;
};

let mf: Miniflare | null = null;
let browser: import('playwright').Browser | null = null;

try {
  // 1. Build the standalone CLI bin AND the real Cloudflare Worker bundle for Miniflare!
  console.log('1. Building CLI bin and worker-relay bundle for Miniflare...');
  const cliBuildRes = spawnSync('pnpm', ['-F', '@fsh.ba/iui-for-t3code', 'run', 'build'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  });
  assert.equal(
    cliBuildRes.status,
    0,
    `CLI build failed:\n${cliBuildRes.stdout}\n${cliBuildRes.stderr}`,
  );
  assert.ok(fs.existsSync(BUILT_BIN_PATH), `Built CLI bin missing at ${BUILT_BIN_PATH}`);

  const buildRes = spawnSync('pnpm', ['-F', '@iui-for-t3code/worker-relay', 'run', 'build'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  });
  assert.equal(buildRes.status, 0, `Worker build failed:\n${buildRes.stdout}\n${buildRes.stderr}`);

  const builtEntry = path.join(
    WORKER_ROOT,
    '.cloudflare/output/v1/workers/default/bundle/index.js',
  );
  assert.ok(fs.existsSync(builtEntry), `Built worker entry missing at ${builtEntry}`);

  const script = fs.readFileSync(builtEntry, 'utf8');
  mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'worker-relay',
          // Pass by contents: Miniflare 5 rejects script paths outside the current directory.
          modules: [{ type: 'ESModule', path: 'index.js', contents: script }],
          compatibilityDate: '2026-12-01',
          compatibilityFlags: ['disable_request_signal'],
          durableObjects: {
            MACHINE_RELAY: { className: 'MachineRelay', useSQLite: true },
          },
          bindings: {
            RELAY_TOKEN: RELAY_SECRET,
            POLAR_API_URL: 'https://api.polar.sh',
          },
        },
      ],
    }),
  );
  const relayOrigin = (await mf.ready).toString().replace(/\/+$/u, '');
  console.log(`   Relay Worker live in Miniflare at ${relayOrigin}`);

  // 2. Configure CLI to connect to the live Miniflare Relay Worker.
  console.log('2. Configuring daemon with relay URL & token...');
  assert.equal(runCli(['config', 'set', 'relay-url', relayOrigin]).status, 0);
  assert.equal(runCli(['config', 'set', 'relay-token', RELAY_SECRET]).status, 0);

  const testRes = runCli(['relay', 'test']);
  assert.equal(testRes.status, 0, `relay test failed: ${testRes.stdout} ${testRes.stderr}`);
  const testJson = JSON.parse(testRes.stdout) as {
    ok: boolean;
    remote: { connected: boolean; authKind: string };
  };
  assert.equal(testJson.ok, true);
  assert.equal(testJson.remote.connected, true);
  assert.equal(testJson.remote.authKind, 'static');

  // 3. Render a round with stock <ui-submit> + choice + canvas and verify phone-mode via relay.
  console.log('3. Testing stock <ui-submit> phone flow via live Relay Worker (with canvas PNG)...');
  const samplePng = path.join(TEST_HOME, 'sample.png');
  fs.writeFileSync(
    samplePng,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64',
    ),
  );
  const renderRes = runCli(['render', '-', '--title', 'Phone Relay E2E'], {
    input: `<ui-choice name="mode" label="Mode" options="fast=Fast,safe=Safe"></ui-choice>
<ui-canvas name="shot" label="Markup" src="${samplePng}"></ui-canvas>
<ui-submit></ui-submit>`,
  });
  assert.equal(renderRes.status, 0, renderRes.stderr);
  const r1 = JSON.parse(renderRes.stdout) as {
    session: string;
    round: number;
    path: string;
    relayBase: string;
  };
  assert.ok(r1.relayBase.startsWith(`${relayOrigin}/v1/r/`));

  const realHtml = fs.readFileSync(r1.path, 'utf8');
  // Simulate a phone where 127.0.0.1 is unreachable (dead port) -> must auto-failover to relayBase!
  const phoneHtml = realHtml.replace(`http://127.0.0.1:${TEST_PORT}`, 'http://127.0.0.1:1');

  browser = await chromium.launch({ args: ['--mute-audio'] });
  const context = await browser.newContext();
  const page = await context.newPage();

  const phoneFrame = await mountInT3Sandbox(page, phoneHtml);
  await phoneFrame.waitForFunction(() => {
    const iui = (
      window as unknown as { IUI?: { status: () => { conn: string; transport: string } } }
    ).IUI;
    const s = iui?.status();
    return s?.conn === 'connected' && s?.transport === 'relay';
  });
  // Auto system bar stays silent (hidden) when connected and healthy.
  const barHiddenWhileHealthy = await phoneFrame.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('.iui-system-bar');
    return Boolean(bar?.hidden);
  });
  assert.equal(barHiddenWhileHealthy, true, 'System bar must stay hidden while healthy');

  // Select choice + drop a pin on canvas -> draft saves across relay -> submit!
  await phoneFrame.getByRole('button', { name: 'Safe' }).click();
  await phoneFrame.locator('.ui-canvas-ink').click({ position: { x: 40, y: 40 } });
  await phoneFrame.locator('.ui-pin-row input').fill('Fix spacing');
  await phoneFrame.waitForFunction(() =>
    (document.querySelector('.ui-draft-note')?.textContent ?? '').includes('Draft saved'),
  );

  // Verify draft reached local daemon disk through the relay!
  const draftCheck = runCli(['read', r1.session, '--draft']);
  assert.equal(draftCheck.status, 0, draftCheck.stderr);
  const draftJson = JSON.parse(draftCheck.stdout) as { answers: { mode: string } };
  assert.equal(draftJson.answers.mode, 'safe');

  // Submit from phone over the relay!
  await phoneFrame.getByRole('button', { name: 'Send to agent' }).click();
  await phoneFrame.waitForFunction(() => {
    const bar = document.querySelector<HTMLElement>('.iui-system-bar');
    return Boolean(bar && !bar.hidden && (bar.textContent ?? '').includes('Agent notified'));
  });
  const submitBtnState = await phoneFrame.evaluate(() => {
    const btn = document.querySelector<HTMLButtonElement>('ui-submit button');
    return { text: btn?.textContent ?? '', disabled: Boolean(btn?.disabled) };
  });
  assert.equal(submitBtnState.text, 'Sent');
  assert.equal(submitBtnState.disabled, true);

  // Verify local daemon saved result.json, extracted canvas PNG to disk, and ran t3 thread send!
  const readRes = runCli(['read', r1.session]);
  assert.equal(readRes.status, 0, readRes.stderr);
  const resultJson = JSON.parse(readRes.stdout) as {
    answers: { mode: string; shot: { image: string; pins: Array<{ text: string }> } };
    notified: boolean;
  };
  assert.equal(resultJson.answers.mode, 'safe');
  assert.equal(resultJson.answers.shot.pins[0]?.text, 'Fix spacing');
  assert.ok(fs.existsSync(resultJson.answers.shot.image), 'Canvas PNG extracted to local disk');
  assert.equal(resultJson.notified, true);
  assert.match(
    fs.readFileSync(MOCK_T3_LOG, 'utf8'),
    new RegExp(`thread send thread-e2e-relay \\[iui-for-t3code ${r1.session} round 1\\]`, 'u'),
  );

  // 4. Test bespoke custom UI with zero <ui-submit>, IUI.on('hydrate'), activation guard, and IUI.submit().
  console.log('4. Testing bespoke custom UI (no <ui-submit>) with hydrate + IUI.submit()...');
  const customRender = runCli(['render', '-', '--title', 'Custom Picker E2E'], {
    input: `<div id="custom-ui" data-iui-lock>
  <span id="stage">empty</span>
  <button id="mark-btn" type="button">Stage draft</button>
  <button id="ink-btn" type="button">Use Ink</button>
</div>
<script>
  const stageEl = document.getElementById('stage');
  IUI.on('hydrate', ({ answers }) => {
    if (answers.step) stageEl.textContent = answers.step;
  });
  document.getElementById('mark-btn').addEventListener('click', () => {
    stageEl.textContent = 'staged';
    IUI.set('step', 'staged');
  });
  document.getElementById('ink-btn').addEventListener('click', () => {
    void IUI.submit({ theme: 'ink' }, { message: 'Ship Ink' });
  });
</script>`,
  });
  assert.equal(customRender.status, 0, customRender.stderr);
  const customInfo = JSON.parse(customRender.stdout) as { session: string; path: string };
  const customPhoneHtml = fs
    .readFileSync(customInfo.path, 'utf8')
    .replace(`http://127.0.0.1:${TEST_PORT}`, 'http://127.0.0.1:1');

  const customFrame = await mountInT3Sandbox(page, customPhoneHtml);
  await customFrame.waitForFunction(() => {
    const iui = (window as unknown as { IUI?: { status: () => { conn: string } } }).IUI;
    return iui?.status().conn === 'connected';
  });

  // Programmatic IUI.submit() without user gesture must be rejected cleanly.
  const noGestureRes = await customFrame.evaluate(async () => {
    const iui = (
      window as unknown as {
        IUI: { submit: (a: Record<string, unknown>) => Promise<{ ok: boolean; reason?: string }> };
      }
    ).IUI;
    return iui.submit({ theme: 'sneaky' });
  });
  assert.equal(noGestureRes.ok, false);
  assert.equal(noGestureRes.reason, 'no-user-activation');

  // Save draft from custom widget, reload iframe, and verify IUI.on('hydrate') restores it.
  await customFrame.locator('#mark-btn').click();
  await customFrame.waitForFunction(() => {
    const iui = (window as unknown as { IUI?: { status: () => { draftState: string } } }).IUI;
    return iui?.status().draftState === 'Draft saved';
  });

  const reloadedCustom = await mountInT3Sandbox(page, customPhoneHtml);
  await reloadedCustom.waitForFunction(
    () => document.querySelector('#stage')?.textContent === 'staged',
  );

  // Click custom "Use Ink" button -> submits via IUI.submit() and displays auto top system bar.
  await reloadedCustom.locator('#ink-btn').click();
  await reloadedCustom.waitForFunction(() => {
    const bar = document.querySelector<HTMLElement>('.iui-system-bar');
    return Boolean(bar && !bar.hidden && (bar.textContent ?? '').includes('Agent notified'));
  });
  const customRead = runCli(['read', customInfo.session]);
  assert.equal(customRead.status, 0, customRead.stderr);
  const customResult = JSON.parse(customRead.stdout) as {
    answers: { step: string; theme: string };
    message: string;
  };
  assert.equal(customResult.answers.step, 'staged');
  assert.equal(customResult.answers.theme, 'ink');
  assert.equal(customResult.message, 'Ship Ink');

  // 4.5. Test generic cross-origin webapp posting chunked binary bytes via headless callback + relay!
  console.log('4.5. Testing headless callback POST (chunked binary) from generic browser page...');
  const cbCreateRes = runCli(['callback', 'create', '--prompt', 'Analyze the binary capture.']);
  assert.equal(cbCreateRes.status, 0, cbCreateRes.stderr);
  const cb = JSON.parse(cbCreateRes.stdout) as {
    id: string;
    url: string;
    token: string;
    expiresAt: string;
  };
  assert.ok(
    cb.url.startsWith(`${relayOrigin}/v1/r/`),
    `Expected relay callback URL, got ${cb.url}`,
  );

  // >512 KiB binary payload exercises multi-chunk WebSocket streaming through Miniflare.
  const bigBinary = new Uint8Array(600 * 1024);
  for (let i = 0; i < bigBinary.length; i += 1) {
    bigBinary[i] = (i * 31) & 0xff;
  }
  const bigBinaryB64 = Buffer.from(bigBinary).toString('base64');

  await page.setContent('<!doctype html><html><body>Generic Webapp</body></html>');
  const cbFirst = await page.evaluate(
    async ({ url, token, b64 }) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
        },
        body: bytes,
      });
      return { status: res.status, json: await res.json() };
    },
    { url: cb.url, token: cb.token, b64: bigBinaryB64 },
  );
  assert.equal(cbFirst.status, 200);
  assert.deepEqual(cbFirst.json, { ok: true });

  const cbPayloadPath = path.join(TEST_HOME, 'callbacks', cb.id, 'payload');
  assert.deepEqual(new Uint8Array(fs.readFileSync(cbPayloadPath)), bigBinary);
  const cbWakeLog = fs.readFileSync(MOCK_T3_LOG, 'utf8');
  assert.ok(cbWakeLog.includes(`[iui-for-t3code callback ${cb.id}] Report received.`));
  assert.ok(cbWakeLog.includes('Analyze the binary capture.'));
  assert.ok(cbWakeLog.includes(`File: ${cbPayloadPath}`));

  const cbSecond = await page.evaluate(
    async ({ url, token }) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: 'duplicate',
      });
      return res.status;
    },
    { url: cb.url, token: cb.token },
  );
  assert.equal(cbSecond, 409);

  // 5. Test host-offline 503 state, offline hydrate, M1/M3 validation, and native window.t3.submit!
  console.log('5. Testing host-offline auto top bar, validation, and native window.t3.submit...');
  const r2Res = runCli(['render', '-', '--session', r1.session, '--title', 'Round 2 Offline'], {
    input: `<ui-text name="reason" label="Reason" required></ui-text>
<span id="hydrated-flag">no</span>
<button id="paper-btn" type="button">Use Paper</button>
<button id="ink-btn" type="button">Use Ink</button>
<script>
  IUI.on('hydrate', () => {
    document.getElementById('hydrated-flag').textContent = 'yes';
  });
  document.getElementById('paper-btn').addEventListener('click', () => {
    void IUI.submit({ theme: 'paper' });
  });
  document.getElementById('ink-btn').addEventListener('click', () => {
    void IUI.submit({ theme: 'ink' });
  });
</script>`,
  });
  assert.equal(r2Res.status, 0, r2Res.stderr);
  const r2 = JSON.parse(r2Res.stdout) as { path: string };
  const r2PhoneHtml = fs
    .readFileSync(r2.path, 'utf8')
    .replace(`http://127.0.0.1:${TEST_PORT}`, 'http://127.0.0.1:1');

  // Stop the local daemon so the Relay Worker reports 503 host-offline.
  assert.equal(runCli(['stop']).status, 0);

  const offlineFrame = await mountInT3Sandbox(page, r2PhoneHtml);
  await offlineFrame.waitForFunction(() => {
    const bar = document.querySelector<HTMLElement>('.iui-system-bar');
    return Boolean(
      bar && !bar.hidden && (bar.textContent ?? '').includes('Host machine is offline'),
    );
  });
  // Offline hydrate fires once so custom widgets finish initializing even when offline.
  await offlineFrame.waitForFunction(
    () => document.querySelector('#hydrated-flag')?.textContent === 'yes',
  );

  // Now with simulated T3 Code native `window.t3.submit`:
  const nativeFrame = await mountInT3Sandbox(page, r2PhoneHtml, { injectNativeT3Submit: true });
  await nativeFrame.waitForFunction(() => {
    const bar = document.querySelector<HTMLElement>('.iui-system-bar');
    return Boolean(bar && !bar.hidden && (bar.textContent ?? '').includes('Send directly'));
  });
  // Required field must NOT be marked invalid before the user attempts to submit.
  const invalidOnLoad = await nativeFrame.evaluate(
    () => document.querySelectorAll('.ui-field.is-invalid').length,
  );
  assert.equal(invalidOnLoad, 0, 'Required field should not paint invalid before submit');

  // First click shows validation warning; clicking a different option must NOT auto-force-submit.
  await nativeFrame.locator('#paper-btn').click();
  await nativeFrame.waitForFunction(() =>
    (document.querySelector('.iui-system-bar')?.textContent ?? '').includes('need attention'),
  );
  await nativeFrame.locator('#ink-btn').click();
  const submittedAfterSecondCard = await nativeFrame.evaluate(
    () => (window as unknown as { __nativeSubmitted: unknown }).__nativeSubmitted,
  );
  assert.equal(submittedAfterSecondCard, null, 'Changing card pick must not bypass validation');

  // Clicking "Send anyway" in the auto top bar explicitly force-submits the latest pick!
  await nativeFrame.getByRole('button', { name: 'Send anyway' }).click();
  await nativeFrame.waitForFunction(() => {
    const bar = document.querySelector<HTMLElement>('.iui-system-bar');
    return Boolean(bar && !bar.hidden && (bar.textContent ?? '').includes('Agent notified'));
  });
  const nativeCaptured = await nativeFrame.evaluate(
    () =>
      (window as unknown as { __nativeSubmitted: { value: { answers: { theme: string } } } })
        .__nativeSubmitted,
  );
  assert.equal(nativeCaptured.value.answers.theme, 'ink');

  console.log('ALL E2E CHECKS PASSED!');
} finally {
  runCli(['stop']);
  if (browser) await browser.close();
  if (mf) await mf.dispose();
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
}
