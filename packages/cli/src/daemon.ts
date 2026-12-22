import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createCallbackHandler } from './callback-handler';
import { computeConfigHash, resolveRuntimeConfig } from './config';
import {
  computeVersionHash,
  DEFAULT_IDLE_MS,
  ensurePrivateDir,
  getDaemonMetaPath,
  getHomeDir,
  getOrCreateMachineId,
  getPort,
  MAX_BODY_BYTES,
  pruneOldCallbacks,
  pruneOldSessions,
  readJsonSafe,
  timingSafeEqualStr,
  writeJsonAtomic,
} from './paths';
import { createRelayClient, type RelayClient } from './relay-client';
import { createRoundHandler, type RoundRequest, type RoundResponse } from './round-handler';

const setCorsHeaders = (res: http.ServerResponse): void => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
};

const sendJson = (res: http.ServerResponse, statusCode: number, payload: unknown): void => {
  setCorsHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
};

const readRequestBody = (req: http.IncomingMessage): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let isTooLarge = false;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        isTooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!isTooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (isTooLarge) {
        reject(Object.assign(new Error('Payload too large (max 20 MiB)'), { statusCode: 413 }));
        return;
      }
      resolve(new Uint8Array(Buffer.concat(chunks)));
    });
    req.on('error', err => reject(err));
  });

export const startDaemon = (): void => {
  const homeDir = getHomeDir();
  ensurePrivateDir(homeDir);
  try {
    process.chdir(homeDir);
  } catch {
    // Keep running if chdir fails; child spawns still set cwd explicitly.
  }

  const port = getPort();
  const machineId = getOrCreateMachineId();
  const versionHash = computeVersionHash();
  const runtimeConfig = resolveRuntimeConfig();
  const configHash = computeConfigHash(runtimeConfig);
  const daemonToken = crypto.randomBytes(24).toString('base64url');
  const idleMs = Number(process.env.IUI_FOR_T3CODE_IDLE_MS || DEFAULT_IDLE_MS);
  const cliInvocation = process.env.IUI_FOR_T3CODE_BIN || 'iui-for-t3code';

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let server: http.Server | null = null;
  let relayClient: RelayClient | null = null;

  const isAllowedHost = (hostHeader: string | undefined): boolean => {
    if (!hostHeader) return false;
    const normalized = hostHeader.toLowerCase().trim();
    if (
      normalized === `127.0.0.1:${port}` ||
      normalized === `localhost:${port}` ||
      normalized === `[::1]:${port}`
    ) {
      return true;
    }
    if (runtimeConfig.publicHost !== undefined && normalized === runtimeConfig.publicHost) {
      return true;
    }
    return false;
  };

  const cleanupDaemonMeta = (): void => {
    const metaPath = getDaemonMetaPath();
    const current = readJsonSafe<{ pid?: number }>(metaPath);
    if (current?.pid === process.pid) {
      try {
        fs.unlinkSync(metaPath);
      } catch {
        // Already removed.
      }
    }
  };

  const shutdown = (code = 0): void => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    relayClient?.stop();
    cleanupDaemonMeta();
    if (server !== null) {
      server.close(() => process.exit(code));
      setTimeout(() => process.exit(code), 500).unref();
    } else {
      process.exit(code);
    }
  };

  const resetIdleTimer = (): void => {
    if (!Number.isFinite(idleMs) || idleMs <= 0) return;
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      shutdown(0);
    }, idleMs);
    idleTimer.unref();
  };

  const extraConnectOrigins = (): readonly string[] => {
    const origins: string[] = [];
    if (runtimeConfig.publicUrl !== undefined) {
      origins.push(new URL(runtimeConfig.publicUrl).origin);
    }
    if (runtimeConfig.relayUrl !== undefined) {
      origins.push(new URL(runtimeConfig.relayUrl).origin);
    }
    return origins;
  };

  const roundHandler = createRoundHandler({
    port,
    machineId,
    versionHash,
    configHash,
    cliInvocation,
    getRelayState: () =>
      relayClient !== null
        ? relayClient.getState()
        : {
            enabled: false,
            connected: false,
            url: runtimeConfig.relayUrl ?? null,
            lastError: null,
          },
    getExtraConnectOrigins: extraConnectOrigins,
  });

  const callbackHandler = createCallbackHandler();

  const dispatchRequest = (request: RoundRequest): Promise<RoundResponse> =>
    request.path.startsWith('/callbacks/')
      ? callbackHandler.handle(request)
      : roundHandler.handle(request);

  const handleHttpRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    resetIdleTimer();

    if (!isAllowedHost(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host' });
      return;
    }

    if (req.method === 'OPTIONS') {
      setCorsHeaders(res);
      res.setHeader('Access-Control-Max-Age', '600');
      res.writeHead(204);
      res.end();
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad URL' });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/shutdown') {
      const provided = url.searchParams.get('daemonToken') ?? '';
      if (!timingSafeEqualStr(provided, daemonToken)) {
        sendJson(res, 401, { ok: false });
        return;
      }
      sendJson(res, 200, { ok: true });
      setTimeout(() => shutdown(0), 20);
      return;
    }

    let body: Uint8Array = new Uint8Array(0);
    if (req.method === 'POST') {
      try {
        body = await readRequestBody(req);
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode ?? 400;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : 'Bad request body',
        });
        return;
      }
    }

    const contentType =
      typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
    const authorization =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;

    const outcome = await dispatchRequest({
      method: req.method ?? 'GET',
      path: url.pathname,
      query: url.search,
      ...(contentType !== undefined && { contentType }),
      ...(authorization !== undefined && { authorization }),
      body,
      isLocal: true,
    });

    if (outcome.contentType.startsWith('text/html')) {
      res.writeHead(outcome.status, {
        'Content-Type': outcome.contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(outcome.extraHeaders ?? {}),
      });
      res.end(Buffer.from(outcome.body));
      return;
    }

    setCorsHeaders(res);
    res.writeHead(outcome.status, {
      'Content-Type': outcome.contentType,
      ...(outcome.extraHeaders ?? {}),
    });
    res.end(Buffer.from(outcome.body));
  };

  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));

  pruneOldSessions();
  pruneOldCallbacks();

  server = http.createServer((req, res) => {
    handleHttpRequest(req, res).catch(err => {
      try {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : 'Internal error',
        });
      } catch {
        // Socket already closed.
      }
    });
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      process.exit(0);
    }
    console.error(`[iui-for-t3code-daemon] failed: ${err.message}`);
    process.exit(1);
  });

  server.listen(port, '127.0.0.1', () => {
    writeJsonAtomic(getDaemonMetaPath(), {
      pid: process.pid,
      port,
      machineId,
      versionHash,
      configHash,
      daemonToken,
      startedAt: Temporal.Now.instant().toString(),
    });
    resetIdleTimer();

    if (
      runtimeConfig.relayEnabled &&
      runtimeConfig.relayUrl !== undefined &&
      runtimeConfig.relayToken !== undefined
    ) {
      relayClient = createRelayClient({
        relayUrl: runtimeConfig.relayUrl,
        relayToken: runtimeConfig.relayToken,
        machineId,
        handleRequest: dispatchRequest,
        onActivity: resetIdleTimer,
      });
      relayClient.start();
    }
  });
};
