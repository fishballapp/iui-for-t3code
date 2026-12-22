import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { inlineBodyAssets } from './assets';
import { type CallbackMeta, countOpenCallbacks } from './callback-handler';
import {
  CONFIG_KEY_TO_FIELD,
  type ConfigKey,
  computeConfigHash,
  normalizeHttpBaseUrl,
  readStoredConfig,
  redactTokenForDisplay,
  resolveRuntimeConfig,
  writeStoredConfig,
} from './config';
import { startDaemon } from './daemon';
import { PACKAGE_VERSION } from './kit-assets';
import {
  buildPageHtml,
  hasProgrammaticSubmitCall,
  loadExtensions,
  type PageConfig,
  validateBodyHtml,
} from './markup';
import {
  CALLBACK_TTL_MS,
  computeVersionHash,
  ensurePrivateDir,
  formatCappedJson,
  generateCallbackId,
  generateSessionId,
  generateToken,
  getCallbackDir,
  getCallbacksDir,
  getConfigPath,
  getDaemonMetaPath,
  getHomeDir,
  getOrCreateMachineId,
  getPort,
  getRoundDir,
  getSessionDir,
  getSessionsDir,
  isValidCallbackId,
  isValidRound,
  isValidSessionId,
  MAX_OPEN_CALLBACKS,
  pruneOldCallbacks,
  pruneOldSessions,
  readJsonSafe,
  rotateMachineId,
  withSessionLock,
  writeFileAtomic,
  writeJsonAtomic,
} from './paths';
import type { RoundDraft, RoundResult, SessionMeta } from './round-handler';

const CLI_NAME = 'iui-for-t3code';

type DaemonHealthJson = {
  readonly ok?: boolean;
  readonly service?: string;
  readonly versionHash?: string;
  readonly configHash?: string;
  readonly machineMatch?: boolean;
  readonly relay?: {
    readonly enabled: boolean;
    readonly connected: boolean;
    readonly url: string | null;
    readonly lastError: string | null;
  };
};

type DaemonMeta = {
  readonly pid?: number;
  readonly port?: number;
  readonly versionHash?: string;
  readonly daemonToken?: string;
};

function fail(msg: string, code = 1): never {
  console.error(`${CLI_NAME}: ${msg}`);
  process.exit(code);
}

const readStdin = (): string => fs.readFileSync(0, 'utf8');

const httpJson = (
  method: string,
  port: number,
  reqPath: string,
  timeoutMs = 1500,
): Promise<{
  readonly reachable: boolean;
  readonly status?: number;
  readonly json?: DaemonHealthJson | null;
  readonly text?: string;
  readonly error?: string;
}> =>
  new Promise(resolve => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        timeout: timeoutMs,
        headers: { Host: `127.0.0.1:${port}` },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: DaemonHealthJson | null = null;
          try {
            json = JSON.parse(text) as DaemonHealthJson;
          } catch {
            json = null;
          }
          resolve({ reachable: true, status: res.statusCode, json, text });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ reachable: false, error: 'timeout' });
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      resolve({ reachable: false, error: err.code || err.message });
    });
    req.end();
  });

const isOurService = (service: string | undefined): boolean => service === 'iui-for-t3code';

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const waitPortClosed = async (port: number, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await httpJson('GET', port, '/health', 300);
    if (!probe.reachable) return true;
    await sleep(80);
  }
  return false;
};

const stopDaemon = async (port: number): Promise<boolean> => {
  const meta = readJsonSafe<DaemonMeta>(getDaemonMetaPath());
  if (meta?.daemonToken && meta.port === port) {
    const res = await httpJson(
      'POST',
      port,
      `/shutdown?daemonToken=${encodeURIComponent(meta.daemonToken)}`,
      1500,
    );
    if (res.reachable && res.status === 200) {
      if (await waitPortClosed(port, 2500)) return true;
    }
  }
  const stillUp = await httpJson('GET', port, '/health', 400);
  if (!stillUp.reachable) return true;
  if (
    isOurService(stillUp.json?.service) &&
    meta?.pid &&
    meta.port === port &&
    meta.versionHash === stillUp.json?.versionHash
  ) {
    try {
      process.kill(meta.pid, 'SIGTERM');
    } catch {
      // Process already exited.
    }
    return waitPortClosed(port, 2000);
  }
  return false;
};

const resolveDaemonBinInvocation = (): string => {
  if (process.env.IUI_FOR_T3CODE_BIN) return process.env.IUI_FOR_T3CODE_BIN;
  const entry = process.argv[1];
  if (entry && entry.endsWith('.ts')) {
    const resolvedEntry = path.isAbsolute(entry) ? entry : path.resolve(entry);
    return `${process.execPath} ${resolvedEntry}`;
  }
  return CLI_NAME;
};

const ensureDaemon = async () => {
  const port = getPort();
  const expectedHash = computeVersionHash();
  const runtimeConfig = resolveRuntimeConfig();
  const expectedConfigHash = computeConfigHash(runtimeConfig);
  const expectedMachine = getOrCreateMachineId();

  const probe = await httpJson(
    'GET',
    port,
    `/health?machineId=${encodeURIComponent(expectedMachine)}`,
    1200,
  );
  if (probe.reachable) {
    if (probe.json?.ok === true && isOurService(probe.json.service)) {
      if (
        probe.json.versionHash === expectedHash &&
        probe.json.configHash === expectedConfigHash &&
        probe.json.machineMatch === true
      ) {
        return {
          port,
          machineId: expectedMachine,
          versionHash: expectedHash,
          runtimeConfig,
          reused: true,
        };
      }
      const stopped = await stopDaemon(port);
      if (!stopped) {
        fail(`Could not stop outdated daemon on port ${port}. Run "${CLI_NAME} stop".`);
      }
    } else {
      fail(
        `Port ${port} is already in use by another process. Set IUI_FOR_T3CODE_PORT or free port ${port}.`,
      );
    }
  }

  const entryScript = process.argv[1];
  if (!entryScript) fail('Unable to determine CLI entrypoint path for spawning daemon.');
  const resolvedEntryScript = path.isAbsolute(entryScript)
    ? entryScript
    : path.resolve(entryScript);
  // Pin the detached daemon to homeDir so deleting an ephemeral worktree never invalidates its cwd.
  const homeDir = getHomeDir();
  ensurePrivateDir(homeDir);
  const child = spawn(process.execPath, [...process.execArgv, resolvedEntryScript, '_daemon'], {
    cwd: homeDir,
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      IUI_FOR_T3CODE_PORT: String(port),
      IUI_FOR_T3CODE_HOME: homeDir,
      IUI_FOR_T3CODE_BIN: resolveDaemonBinInvocation(),
    },
  });
  child.unref();

  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    const res = await httpJson('GET', port, '/health', 400);
    if (res.reachable && res.json?.ok === true && isOurService(res.json.service)) {
      return {
        port,
        machineId: expectedMachine,
        versionHash: expectedHash,
        runtimeConfig,
        reused: false,
      };
    }
    await sleep(80);
  }
  fail(`Timed out waiting for daemon on 127.0.0.1:${port}.`);
};

const findLatestSessionForThread = (threadId: string) => {
  const root = getSessionsDir();
  if (!fs.existsSync(root)) return null;
  let best: { readonly session: string; readonly meta: SessionMeta; readonly ts: number } | null =
    null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const meta = readJsonSafe<SessionMeta>(path.join(root, entry.name, 'meta.json'));
    if (meta === null) continue;
    if (threadId && meta.threadId !== threadId) continue;
    let ts = 0;
    const iso = meta.updatedAt || meta.createdAt;
    if (iso) {
      try {
        ts = Temporal.Instant.from(iso).epochMilliseconds;
      } catch {
        ts = 0;
      }
    }
    if (best === null || ts > best.ts) {
      best = { session: meta.session, meta, ts };
    }
  }
  return best;
};

const cmdRender = async (args: readonly string[]): Promise<void> => {
  let bodyArg: string | null = null;
  let title = '';
  let sessionId = '';
  let threadId = process.env.T3CODE_THREAD_ID || '';
  const usePaths: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--title') {
      title = args[++i] ?? '';
    } else if (arg === '--session') {
      sessionId = args[++i] ?? '';
    } else if (arg === '--use') {
      const nextPath = args[++i];
      if (!nextPath) fail('--use requires a path');
      usePaths.push(nextPath);
    } else if (arg === '--thread') {
      threadId = args[++i] ?? '';
    } else if (arg.startsWith('--')) {
      fail(`Unknown flag for render: ${arg}`);
    } else if (bodyArg === null) {
      bodyArg = arg;
    } else {
      fail(`Unexpected positional argument: ${arg}`);
    }
  }

  if (bodyArg === null) {
    fail(`Usage: ${CLI_NAME} render <body.html | -> --title "…" [--session id] [--use path]...`);
  }
  if (!title) fail('--title is required');

  let rawBody: string;
  let baseDir = process.cwd();
  if (bodyArg === '-') {
    rawBody = readStdin();
  } else {
    const absBody = path.resolve(bodyArg);
    if (!fs.existsSync(absBody)) fail(`Body file not found: ${bodyArg}`);
    rawBody = fs.readFileSync(absBody, 'utf8');
    baseDir = path.dirname(absBody);
  }

  const { errors, hasSubmit, hasProgrammaticSubmit } = validateBodyHtml(rawBody);
  if (errors.length > 0) {
    fail(`Invalid body markup:\n  - ${errors.join('\n  - ')}`);
  }

  const extensions = loadExtensions(usePaths);
  if (!hasSubmit && !hasProgrammaticSubmit && !hasProgrammaticSubmitCall(extensions.js)) {
    fail(
      'Invalid body markup:\n  - Page has no way to submit. Add <ui-submit></ui-submit> or wire a custom action to IUI.submit(...).',
    );
  }
  const inlinedBody = inlineBodyAssets(rawBody, baseDir);

  ensurePrivateDir(getHomeDir());
  pruneOldSessions();
  const { port, machineId, runtimeConfig } = await ensureDaemon();

  const isFollowUp = Boolean(sessionId);
  if (isFollowUp && !isValidSessionId(sessionId)) fail(`Invalid --session id: ${sessionId}`);
  if (!isFollowUp) sessionId = generateSessionId();

  const sessionDir = getSessionDir(sessionId);

  const output = await withSessionLock(sessionDir, () => {
    const nowIso = Temporal.Now.instant().toString();
    let meta: SessionMeta;
    let round: number;

    if (isFollowUp) {
      const existingMeta = readJsonSafe<SessionMeta>(path.join(sessionDir, 'meta.json'));
      if (existingMeta === null) fail(`Session not found: ${sessionId}`);
      round = (existingMeta.latestRound || 1) + 1;
      meta = {
        ...existingMeta,
        title,
        threadId: threadId || existingMeta.threadId || '',
        latestRound: round,
        updatedAt: nowIso,
      };
    } else {
      round = 1;
      meta = {
        session: sessionId,
        title,
        threadId,
        t3CliPath: process.env.T3CODE_CLI_PATH || '',
        t3Env: collectT3Env(),
        token: generateToken(),
        latestRound: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    }

    const roundDir = getRoundDir(sessionId, round);
    ensurePrivateDir(roundDir);

    const apiBase = `http://127.0.0.1:${port}`;
    const fullUrl = `${apiBase}/full/${encodeURIComponent(sessionId)}/${round}?token=${encodeURIComponent(meta.token)}`;
    const relayBase =
      runtimeConfig.relayEnabled && runtimeConfig.relayUrl !== undefined
        ? `${runtimeConfig.relayUrl}/v1/r/${encodeURIComponent(machineId)}`
        : undefined;

    const config: PageConfig = {
      v: 1,
      session: sessionId,
      round,
      title,
      apiBase,
      ...(runtimeConfig.publicUrl !== undefined && { directBase: runtimeConfig.publicUrl }),
      ...(relayBase !== undefined && { relayBase }),
      token: meta.token,
      machineId,
      fullUrl,
    };

    const pageHtml = buildPageHtml({
      title,
      bodyHtml: inlinedBody,
      config,
      extensions,
    });

    writeFileAtomic(path.join(roundDir, 'body.html'), rawBody, 0o600);
    const pagePath = path.join(roundDir, 'page.html');
    writeFileAtomic(pagePath, pageHtml, 0o600);
    writeJsonAtomic(path.join(sessionDir, 'meta.json'), meta);

    return {
      session: sessionId,
      round,
      path: pagePath,
      fullUrl,
      ...(runtimeConfig.publicUrl !== undefined && { directBase: runtimeConfig.publicUrl }),
      ...(relayBase !== undefined && { relayBase }),
    };
  });

  console.log(JSON.stringify(output));
};

const cmdRead = (args: readonly string[]): void => {
  let sessionId = '';
  let roundArg: number | null = null;
  let wantDraft = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--round') {
      roundArg = Number(args[++i]);
      if (!isValidRound(roundArg)) fail(`Invalid --round: ${roundArg}`);
    } else if (arg === '--draft') {
      wantDraft = true;
    } else if (arg.startsWith('--')) {
      fail(`Unknown flag for read: ${arg}`);
    } else if (!sessionId) {
      sessionId = arg;
    } else {
      fail(`Unexpected argument: ${arg}`);
    }
  }

  if (!sessionId) {
    const found = findLatestSessionForThread(process.env.T3CODE_THREAD_ID || '');
    if (found === null) {
      fail('No session specified and no session found for current thread.');
    }
    sessionId = found.session;
  }

  if (!isValidSessionId(sessionId)) fail(`Invalid session id: ${sessionId}`);
  const meta = readJsonSafe<SessionMeta>(path.join(getSessionDir(sessionId), 'meta.json'));
  if (meta === null) fail(`Session not found: ${sessionId}`);

  const round = roundArg ?? (meta.latestRound || 1);
  const roundDir = getRoundDir(sessionId, round);
  if (!fs.existsSync(roundDir)) fail(`Round ${round} not found for session ${sessionId}`);

  if (wantDraft) {
    const draft = readJsonSafe<RoundDraft>(path.join(roundDir, 'draft.json'));
    if (draft === null) {
      console.log(JSON.stringify({ status: 'empty', session: sessionId, round }, null, 2));
      process.exit(2);
    }
    console.log(formatCappedJson({ status: 'draft', session: sessionId, round, ...draft }));
    return;
  }

  const result = readJsonSafe<RoundResult>(path.join(roundDir, 'result.json'));
  if (result === null) {
    console.log(JSON.stringify({ status: 'pending', session: sessionId, round }, null, 2));
    process.exit(2);
  }

  console.log(formatCappedJson(result));
};

const parsePastedPayload = (rawText: string): Record<string, unknown> => {
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error('Stdin is empty');

  try {
    const direct: unknown = JSON.parse(trimmed);
    if (direct !== null && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Fall through to fenced block parser.
  }

  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```[ \t]*$/mu.exec(trimmed);
  if (fence?.[1]) {
    const parsed: unknown = JSON.parse(fence[1].trim());
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }

  throw new Error('Could not find valid JSON object (raw or fenced block)');
};

const cmdImport = async (args: readonly string[]): Promise<void> => {
  let sessionId = '';
  let roundArg: number | null = null;
  let isForce = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--round') {
      roundArg = Number(args[++i]);
      if (!isValidRound(roundArg)) fail(`Invalid --round: ${roundArg}`);
    } else if (arg === '--force') {
      isForce = true;
    } else if (arg.startsWith('--')) {
      fail(`Unknown flag for import: ${arg}`);
    } else if (!sessionId) {
      sessionId = arg;
    } else {
      fail(`Unexpected argument: ${arg}`);
    }
  }

  const raw = readStdin();
  let payload: Record<string, unknown>;
  try {
    payload = parsePastedPayload(raw);
  } catch (err) {
    fail(`Could not parse pasted answers: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!sessionId && typeof payload.session === 'string') {
    sessionId = payload.session;
  }
  if (!isValidSessionId(sessionId)) {
    fail('Provide <session> argument or include "session" in the pasted JSON.');
  }

  const sessionDir = getSessionDir(sessionId);
  if (!fs.existsSync(path.join(sessionDir, 'meta.json'))) fail(`Session not found: ${sessionId}`);

  const result = await withSessionLock(sessionDir, () => {
    const meta = readJsonSafe<SessionMeta>(path.join(sessionDir, 'meta.json'));
    if (meta === null) fail(`Session not found: ${sessionId}`);

    const payloadRound = typeof payload.round === 'number' ? payload.round : 0;
    const round = roundArg ?? (isValidRound(payloadRound) ? payloadRound : meta.latestRound || 1);
    const roundDir = getRoundDir(sessionId, round);
    if (!fs.existsSync(roundDir)) fail(`Round ${round} not found for session ${sessionId}`);

    const resultPath = path.join(roundDir, 'result.json');
    const existing = readJsonSafe<RoundResult>(resultPath);
    if (existing !== null && !isForce) {
      fail(
        `Round ${round} of session ${sessionId} already has a submitted result (pass --force to overwrite).`,
      );
    }

    const submittedAt = Temporal.Now.instant().toString();
    const toRec = (val: unknown): Record<string, unknown> =>
      val !== null && typeof val === 'object' && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : {};
    const toStrRec = (val: unknown): Record<string, string> => {
      const rec = toRec(val);
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (typeof v === 'string') out[k] = v;
      }
      return out;
    };
    const toStrArr = (val: unknown): string[] =>
      Array.isArray(val) ? val.filter((x): x is string => typeof x === 'string') : [];

    const nextResult: RoundResult = {
      v: 1,
      session: sessionId,
      round,
      answers: toRec(payload.answers),
      notes: toStrRec(payload.notes),
      message: typeof payload.message === 'string' ? payload.message : '',
      untouched: toStrArr(payload.untouched),
      unanswered: toStrArr(payload.unanswered),
      invalid: toStrRec(payload.invalid),
      submittedAt,
      notified: true,
      imported: true,
    };

    writeJsonAtomic(resultPath, nextResult);
    try {
      fs.unlinkSync(path.join(roundDir, 'submitted-internal.json'));
    } catch {
      // May not exist.
    }
    writeJsonAtomic(path.join(sessionDir, 'meta.json'), { ...meta, updatedAt: submittedAt });
    return nextResult;
  });

  console.log(formatCappedJson(result));
};

const isConfigKey = (value: string): value is ConfigKey => value in CONFIG_KEY_TO_FIELD;

const cmdConfig = async (args: readonly string[]): Promise<void> => {
  const [sub, keyArg, valueArg] = args;

  if (sub === 'path') {
    console.log(getConfigPath());
    return;
  }

  if (!sub || sub === 'get') {
    const resolved = resolveRuntimeConfig();
    console.log(
      JSON.stringify(
        {
          configPath: getConfigPath(),
          publicUrl: resolved.publicUrl ?? null,
          relayUrl: resolved.relayUrl ?? null,
          relayToken: redactTokenForDisplay(resolved.relayToken),
          relayEnabled: resolved.relayEnabled,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (sub === 'set') {
    if (!keyArg || !isConfigKey(keyArg)) {
      fail(`Unknown config key "${keyArg ?? ''}". Valid keys: public-url, relay-url, relay-token`);
    }
    const rawValue = valueArg === '-' ? readStdin().trim() : (valueArg ?? '').trim();
    if (!rawValue) fail(`Value is required for "config set ${keyArg}" (pass "-" to read stdin).`);

    const normalizedValue =
      keyArg === 'public-url' || keyArg === 'relay-url'
        ? normalizeHttpBaseUrl(rawValue, keyArg)
        : rawValue;

    const current = readStoredConfig();
    const field = CONFIG_KEY_TO_FIELD[keyArg];
    const next = { ...current, [field]: normalizedValue };
    writeStoredConfig(next);
    if (
      keyArg === 'relay-token' &&
      current.relayToken !== undefined &&
      current.relayToken !== normalizedValue
    ) {
      rotateMachineId();
    }

    const resolved = resolveRuntimeConfig(next);
    const port = getPort();
    const probe = await httpJson('GET', port, '/health', 600);
    if (probe.reachable || resolved.relayEnabled) {
      await ensureDaemon();
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          key: keyArg,
          publicUrl: resolved.publicUrl ?? null,
          relayUrl: resolved.relayUrl ?? null,
          relayToken: redactTokenForDisplay(resolved.relayToken),
          relayEnabled: resolved.relayEnabled,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (sub === 'unset') {
    if (!keyArg || !isConfigKey(keyArg)) {
      fail(`Unknown config key "${keyArg ?? ''}". Valid keys: public-url, relay-url, relay-token`);
    }
    const current = readStoredConfig();
    const field = CONFIG_KEY_TO_FIELD[keyArg];
    const next = { ...current };
    delete next[field];
    writeStoredConfig(next);

    const port = getPort();
    const probe = await httpJson('GET', port, '/health', 600);
    if (probe.reachable && isOurService(probe.json?.service)) {
      await ensureDaemon();
    }

    const resolved = resolveRuntimeConfig(next);
    console.log(
      JSON.stringify(
        {
          ok: true,
          unset: keyArg,
          publicUrl: resolved.publicUrl ?? null,
          relayUrl: resolved.relayUrl ?? null,
          relayToken: redactTokenForDisplay(resolved.relayToken),
          relayEnabled: resolved.relayEnabled,
        },
        null,
        2,
      ),
    );
    return;
  }

  fail(`Unknown config subcommand: ${sub}. Use: get | set | unset | path`);
};

const cmdRelay = async (args: readonly string[]): Promise<void> => {
  const [sub = 'status'] = args;
  if (sub !== 'status' && sub !== 'test') {
    fail(`Unknown relay subcommand: ${sub}. Use: status | test`);
  }

  const resolved = resolveRuntimeConfig();
  const machineId = getOrCreateMachineId();
  if (!resolved.relayEnabled || !resolved.relayUrl || !resolved.relayToken) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          configured: false,
          relayUrl: resolved.relayUrl ?? null,
          hint: `Configure a relay token with: ${CLI_NAME} config set relay-token <token-or-license-key>`,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }

  if (sub === 'test') {
    await ensureDaemon();
    // Allow brief window for newly spawned daemon socket handshake.
    const deadline = Date.now() + 2500;
    const port = getPort();
    while (Date.now() < deadline) {
      const probe = await httpJson('GET', port, '/health', 500);
      if (probe.json?.relay?.connected) break;
      await sleep(100);
    }
  }

  const statusUrl = `${resolved.relayUrl}/v1/machines/${encodeURIComponent(machineId)}/status`;
  const response = await fetch(statusUrl, {
    method: 'GET',
    headers: { Authorization: `Bearer ${resolved.relayToken}` },
  }).catch(err => ({
    ok: false as const,
    error: err instanceof Error ? err.message : String(err),
  }));

  if (!('status' in response)) {
    fail(`Could not reach relay at ${resolved.relayUrl}: ${response.error}`);
  }

  const body: unknown = await response.json().catch(() => null);
  const localProbe = await httpJson('GET', getPort(), '/health', 600);
  console.log(
    JSON.stringify(
      {
        ok: response.ok,
        httpStatus: response.status,
        relayUrl: resolved.relayUrl,
        machineId,
        remote: body,
        localDaemon: localProbe.reachable ? (localProbe.json?.relay ?? null) : null,
      },
      null,
      2,
    ),
  );
  if (!response.ok) process.exit(1);
};

const cmdDoctor = async (): Promise<void> => {
  const port = getPort();
  const homeDir = getHomeDir();
  const expectedHash = computeVersionHash();
  const resolvedConfig = resolveRuntimeConfig();
  const expectedConfigHash = computeConfigHash(resolvedConfig);
  const daemonMeta = readJsonSafe<DaemonMeta>(getDaemonMetaPath());
  const probe = await httpJson('GET', port, '/health', 1000);
  const cliPath = process.env.T3CODE_CLI_PATH || '';
  const cliOk = cliPath ? fs.existsSync(cliPath) : false;

  let sessionCount = 0;
  const sessionsRoot = getSessionsDir();
  if (fs.existsSync(sessionsRoot)) {
    sessionCount = fs
      .readdirSync(sessionsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).length;
  }

  const report = {
    version: PACKAGE_VERSION,
    node: process.version,
    homeDir,
    configPath: getConfigPath(),
    port,
    expectedVersionHash: expectedHash,
    expectedConfigHash,
    config: {
      publicUrl: resolvedConfig.publicUrl ?? null,
      relayUrl: resolvedConfig.relayUrl ?? null,
      relayToken: redactTokenForDisplay(resolvedConfig.relayToken),
      relayEnabled: resolvedConfig.relayEnabled,
    },
    daemon: probe.reachable
      ? {
          running: true,
          service: probe.json?.service ?? 'unknown',
          pid: daemonMeta?.port === port ? (daemonMeta.pid ?? null) : null,
          versionHash: probe.json?.versionHash ?? null,
          configHash: probe.json?.configHash ?? null,
          upToDate:
            probe.json?.versionHash === expectedHash &&
            probe.json?.configHash === expectedConfigHash,
          relay: probe.json?.relay ?? null,
        }
      : { running: false },
    t3CliPath: cliPath || null,
    t3CliExecutable: cliOk,
    t3ThreadId: process.env.T3CODE_THREAD_ID || null,
    sessionCount,
  };
  console.log(JSON.stringify(report, null, 2));
};

const cmdStop = async (): Promise<void> => {
  const port = getPort();
  const probe = await httpJson('GET', port, '/health', 800);
  if (!probe.reachable) {
    console.log(JSON.stringify({ ok: true, stopped: false, reason: 'not running' }));
    return;
  }
  if (!isOurService(probe.json?.service)) {
    fail(`Port ${port} is not running ${CLI_NAME}.`);
  }
  const stopped = await stopDaemon(port);
  if (!stopped) fail(`Failed to stop daemon on port ${port}`);
  console.log(JSON.stringify({ ok: true, stopped: true, port }));
};

const collectT3Env = (): Record<string, string> => {
  const t3Env: Record<string, string> = {};
  if (process.env.T3CODE_HOME) t3Env.T3CODE_HOME = process.env.T3CODE_HOME;
  if (process.env.T3CODE_DESKTOP_HOST_SCOPE) {
    t3Env.T3CODE_DESKTOP_HOST_SCOPE = process.env.T3CODE_DESKTOP_HOST_SCOPE;
  }
  return t3Env;
};

const isExecutableFile = (filePath: string): boolean => {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
};

const resolveExecutablePath = (rawCommand: string): string | null => {
  const trimmed = rawCommand.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    const resolved = path.resolve(trimmed);
    return isExecutableFile(resolved) ? resolved : null;
  }
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, trimmed);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
};

const cmdCallback = async (args: readonly string[]): Promise<void> => {
  const [sub, ...rest] = args;

  if (sub === 'create') {
    let prompt = '';
    let threadId = process.env.T3CODE_THREAD_ID || '';

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i] ?? '';
      if (arg === '--prompt') {
        const nextPrompt = rest[++i];
        if (nextPrompt === undefined) fail('--prompt requires a value');
        prompt = nextPrompt;
      } else if (arg === '--thread') {
        const nextThread = rest[++i];
        if (!nextThread) fail('--thread requires a thread ID');
        threadId = nextThread;
      } else if (arg.startsWith('--')) {
        fail(`Unknown flag for callback create: ${arg}`);
      } else {
        fail(`Unexpected positional argument: ${arg}`);
      }
    }

    if (prompt.includes('\0')) {
      fail('--prompt must not contain NUL bytes.');
    }

    const rawCliPath = process.env.T3CODE_CLI_PATH || '';
    const resolvedCliPath = resolveExecutablePath(rawCliPath);
    if (process.env.IUI_FOR_T3CODE_NO_WAKE !== '1') {
      if (!threadId) {
        fail('Missing thread ID. Run inside T3 Code or pass --thread <id>.');
      }
      if (resolvedCliPath === null) {
        fail(
          'Missing executable T3CODE_CLI_PATH. Run inside T3 Code so callbacks can wake the thread.',
        );
      }
    }

    ensurePrivateDir(getHomeDir());
    const { port, machineId, runtimeConfig } = await ensureDaemon();

    // Serialize pruning, open-cap counting, and creation under the callbacks directory lock.
    const created = await withSessionLock(getCallbacksDir(), () => {
      pruneOldCallbacks();
      if (countOpenCallbacks() >= MAX_OPEN_CALLBACKS) return null;

      const id = generateCallbackId();
      const token = generateToken();
      const callbackDir = getCallbackDir(id);
      const nowInstant = Temporal.Now.instant();
      const createdAt = nowInstant.toString();
      const expiresAt = Temporal.Instant.fromEpochMilliseconds(
        nowInstant.epochMilliseconds + CALLBACK_TTL_MS,
      ).toString();

      const meta: CallbackMeta = {
        id,
        threadId,
        t3CliPath: resolvedCliPath ?? rawCliPath,
        t3Env: collectT3Env(),
        token,
        prompt,
        createdAt,
        expiresAt,
      };
      writeJsonAtomic(path.join(callbackDir, 'meta.json'), meta);
      return { id, token, expiresAt };
    });

    if (created === null) {
      fail(
        `Open callback limit reached (${MAX_OPEN_CALLBACKS}). Close unused callbacks with "${CLI_NAME} callback close <id>".`,
      );
    }

    const baseUrl = (() => {
      if (runtimeConfig.relayEnabled && runtimeConfig.relayUrl !== undefined) {
        return `${runtimeConfig.relayUrl}/v1/r/${encodeURIComponent(machineId)}`;
      }
      if (runtimeConfig.publicUrl !== undefined) {
        return runtimeConfig.publicUrl;
      }
      return `http://127.0.0.1:${port}`;
    })();

    const url = `${baseUrl}/callbacks/${encodeURIComponent(created.id)}`;
    console.log(
      JSON.stringify({ id: created.id, url, token: created.token, expiresAt: created.expiresAt }),
    );
    return;
  }

  if (sub === 'close') {
    const id = rest[0] ?? '';
    if (!id || rest.length > 1) {
      fail(`Usage: ${CLI_NAME} callback close <id>`);
    }
    if (!isValidCallbackId(id)) fail(`Invalid callback id: ${id}`);

    const callbackDir = getCallbackDir(id);
    const metaPath = path.join(callbackDir, 'meta.json');
    if (!fs.existsSync(metaPath)) fail(`Callback not found: ${id}`);

    const outcome = await withSessionLock(callbackDir, () => {
      const existing = readJsonSafe<CallbackMeta>(metaPath);
      if (existing === null) return null;
      if (existing.receivedAt !== undefined || existing.closedAt !== undefined) {
        return { ok: true, id, alreadyClosed: true };
      }
      const closedAt = Temporal.Now.instant().toString();
      writeJsonAtomic(metaPath, { ...existing, closedAt });
      return { ok: true, id, closedAt };
    });
    if (outcome === null) fail(`Callback not found: ${id}`);

    console.log(JSON.stringify(outcome));
    return;
  }

  fail(`Unknown callback subcommand: ${sub ?? ''}. Use: create | close`);
};

const printUsage = (): void => {
  console.log(`Usage:
  ${CLI_NAME} render <body.html | -> --title "…" [--session id] [--use path]... [--thread id]
  ${CLI_NAME} read [session] [--round n] [--draft]
  ${CLI_NAME} import [session] [--round n] [--force]
  ${CLI_NAME} callback create [--prompt "…"] [--thread id]
  ${CLI_NAME} callback close <id>
  ${CLI_NAME} config get | set <public-url|relay-url|relay-token> <value|-> | unset <key> | path
  ${CLI_NAME} relay status | test
  ${CLI_NAME} doctor
  ${CLI_NAME} stop
  ${CLI_NAME} --version`);
};

export const runCli = async (argv: readonly string[]): Promise<void> => {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage();
    return;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(PACKAGE_VERSION);
    return;
  }
  if (cmd === '_daemon') {
    startDaemon();
    return;
  }

  try {
    if (cmd === 'render') {
      await cmdRender(rest);
    } else if (cmd === 'read') {
      cmdRead(rest);
    } else if (cmd === 'import') {
      await cmdImport(rest);
    } else if (cmd === 'callback') {
      await cmdCallback(rest);
    } else if (cmd === 'config') {
      await cmdConfig(rest);
    } else if (cmd === 'relay') {
      await cmdRelay(rest);
    } else if (cmd === 'doctor') {
      await cmdDoctor();
    } else if (cmd === 'stop') {
      await cmdStop();
    } else {
      fail(`Unknown command: ${cmd}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
};
