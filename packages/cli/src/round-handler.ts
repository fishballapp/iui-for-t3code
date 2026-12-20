import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ASSET_FILE_PATTERN } from '@iui-for-t3code/protocol/relay';
import { extractDataImages, mimeFromPath } from './assets';
import {
  ensurePrivateDir,
  getHomeDir,
  getRoundDir,
  getSessionDir,
  isValidRound,
  isValidSessionId,
  readJsonSafe,
  timingSafeEqualStr,
  withSessionLock,
  writeJsonAtomic,
} from './paths';

export type SessionMeta = {
  readonly session: string;
  readonly title: string;
  readonly threadId: string;
  readonly t3CliPath: string;
  readonly t3Env: Record<string, string>;
  readonly token: string;
  readonly latestRound: number;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type RoundDraft = {
  readonly rev: number;
  readonly answers: Record<string, unknown>;
  readonly notes: Record<string, string>;
  readonly message: string;
  readonly touched: readonly string[];
  readonly untouched: readonly string[];
  readonly internal?: Record<string, unknown>;
  readonly updatedAt: string;
};

export type RoundResult = {
  readonly v: 1;
  readonly session: string;
  readonly round: number;
  readonly answers: Record<string, unknown>;
  readonly notes: Record<string, string>;
  readonly message: string;
  readonly untouched: readonly string[];
  readonly unanswered: readonly string[];
  readonly invalid: Record<string, string>;
  readonly submittedAt: string;
  notified: boolean;
  notifyError?: string;
  readonly imported?: boolean;
};

export type RoundRequest = {
  readonly method: string;
  readonly path: string;
  readonly query: string;
  readonly authorization?: string;
  readonly body: Uint8Array;
  readonly isLocal: boolean;
};

export type RoundResponse = {
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array;
  readonly extraHeaders?: Record<string, string>;
};

export type RoundHandlerDeps = {
  readonly port: number;
  readonly machineId: string;
  readonly versionHash: string;
  readonly configHash: string;
  readonly cliInvocation: string;
  readonly getRelayState: () => {
    readonly enabled: boolean;
    readonly connected: boolean;
    readonly url: string | null;
    readonly lastError: string | null;
  };
  readonly getExtraConnectOrigins: () => readonly string[];
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const jsonRes = (status: number, payload: Record<string, unknown>): RoundResponse => ({
  status,
  contentType: 'application/json; charset=utf-8',
  body: textEncoder.encode(JSON.stringify(payload)),
});

const parseBearer = (authorization: string | undefined): string => {
  if (!authorization) return '';
  const match = /^Bearer\s+(.+)$/iu.exec(authorization.trim());
  return match?.[1]?.trim() ?? '';
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const toStringRecord = (value: unknown): Record<string, string> => {
  if (!isPlainRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof val === 'string') out[key] = val;
  }
  return out;
};

const toStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const loadAuthenticatedSession = (
  sessionId: string,
  token: string,
): { readonly sessionDir: string; readonly meta: SessionMeta } | null => {
  if (!isValidSessionId(sessionId) || !token) return null;
  const sessionDir = getSessionDir(sessionId);
  const meta = readJsonSafe<SessionMeta>(path.join(sessionDir, 'meta.json'));
  if (meta === null || !timingSafeEqualStr(meta.token, token)) return null;
  return { sessionDir, meta };
};

const getRoundStatus = (
  meta: SessionMeta,
  round: number,
  result: RoundResult | null,
): 'open' | 'submitted' | 'superseded' => {
  if (result !== null) return 'submitted';
  if (round < (meta.latestRound || 1)) return 'superseded';
  return 'open';
};

const findLatestPriorRoundData = (sessionId: string, round: number) => {
  for (let priorRound = round - 1; priorRound >= 1; priorRound -= 1) {
    const prevDir = getRoundDir(sessionId, priorRound);
    const prevResult = readJsonSafe<RoundResult>(path.join(prevDir, 'result.json'));
    const prevDraft = readJsonSafe<RoundDraft>(path.join(prevDir, 'draft.json'));
    const prevSubInternal = readJsonSafe<Record<string, unknown>>(
      path.join(prevDir, 'submitted-internal.json'),
    );
    const src = prevResult ?? prevDraft;
    if (src !== null) {
      return {
        prevAnswers: src.answers ?? null,
        prevNotes: src.notes ?? null,
        prevInternal: prevResult?.imported
          ? null
          : (prevSubInternal ?? prevDraft?.internal ?? null),
      };
    }
  }
  return { prevAnswers: null, prevNotes: null, prevInternal: null };
};

const MAX_WAKE_OUTPUT_CHARS = 1000;

const runT3ThreadSend = (
  meta: SessionMeta,
  sessionId: string,
  round: number,
  cliInvocation: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
  if (process.env.IUI_FOR_T3CODE_NO_WAKE === '1') {
    return Promise.resolve({ ok: false, error: 'Wake disabled by NO_WAKE env' });
  }
  const { threadId } = meta;
  const cliPath = meta.t3CliPath || process.env.T3CODE_CLI_PATH || '';
  if (!threadId || !cliPath) {
    return Promise.resolve({ ok: false, error: 'Missing threadId or T3CODE_CLI_PATH' });
  }

  const msg = `[iui-for-t3code ${sessionId} round ${round}] Submitted. Run: ${cliInvocation} read ${sessionId} --round ${round}`;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME || '',
    ...meta.t3Env,
  };

  return new Promise(resolve => {
    let isDone = false;
    let stdout = '';
    let stderr = '';
    let child: ReturnType<typeof spawn>;
    try {
      // Resolve a fresh cwd path so wake never inherits an unlinked daemon cwd.
      const wakeCwd = getHomeDir();
      ensurePrivateDir(wakeCwd);
      child = spawn(cliPath, ['thread', 'send', threadId, msg], {
        cwd: wakeCwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const timer = setTimeout(() => {
      if (isDone) return;
      isDone = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already-exited process.
      }
      resolve({ ok: false, error: 't3 thread send timed out' });
    }, 12_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_WAKE_OUTPUT_CHARS) {
        stdout += chunk.toString('utf8').slice(0, MAX_WAKE_OUTPUT_CHARS - stdout.length);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_WAKE_OUTPUT_CHARS) {
        stderr += chunk.toString('utf8').slice(0, MAX_WAKE_OUTPUT_CHARS - stderr.length);
      }
    });
    child.on('error', err => {
      if (isDone) return;
      isDone = true;
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
    child.on('close', code => {
      if (isDone) return;
      isDone = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      const output = stderr.trim() || stdout.trim();
      resolve({ ok: false, error: output || `t3 exited with code ${code}` });
    });
  });
};

export const createRoundHandler = (deps: RoundHandlerDeps) => {
  const sessionQueues = new Map<string, Promise<unknown>>();

  const enqueueSession = <T>(
    sessionId: string,
    sessionDir: string,
    fn: () => Promise<T> | T,
  ): Promise<T> => {
    const prev = sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => withSessionLock(sessionDir, fn));
    sessionQueues.set(sessionId, next);
    void next
      .finally(() => {
        if (sessionQueues.get(sessionId) === next) sessionQueues.delete(sessionId);
      })
      .catch(() => {});
    return next;
  };

  const handle = async (request: RoundRequest): Promise<RoundResponse> => {
    const searchParams = new URLSearchParams(
      request.query.startsWith('?') ? request.query.slice(1) : request.query,
    );
    const { method, path: pathname, isLocal } = request;

    if (method === 'GET' && pathname === '/health') {
      const expectedMachine = searchParams.get('machineId');
      const relay = deps.getRelayState();
      return jsonRes(200, {
        ok: true,
        service: 'iui-for-t3code',
        versionHash: deps.versionHash,
        configHash: deps.configHash,
        port: deps.port,
        relay,
        ...(expectedMachine !== null && {
          machineMatch: timingSafeEqualStr(expectedMachine, deps.machineId),
        }),
      });
    }

    // Standalone local page view (never allowed through the remote relay).
    const fullMatch = /^\/full\/([^/]+)\/(\d+)$/u.exec(pathname);
    if (method === 'GET' && fullMatch !== null) {
      if (!isLocal) return jsonRes(404, { ok: false });
      const sessionId = decodeURIComponent(fullMatch[1] ?? '');
      const round = Number(fullMatch[2]);
      const token = parseBearer(request.authorization) || (searchParams.get('token') ?? '');
      const auth = loadAuthenticatedSession(sessionId, token);
      if (auth === null || !isValidRound(round)) return jsonRes(401, { ok: false });
      const pagePath = path.join(getRoundDir(sessionId, round), 'page.html');
      if (!fs.existsSync(pagePath)) return jsonRes(404, { ok: false });
      const html = fs.readFileSync(pagePath, 'utf8');
      const connectOrigins = [
        `http://127.0.0.1:${deps.port}`,
        ...deps.getExtraConnectOrigins(),
      ].join(' ');
      return {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: textEncoder.encode(html),
        extraHeaders: {
          'Content-Security-Policy': [
            "default-src 'none'",
            "script-src 'unsafe-inline'",
            "style-src 'unsafe-inline'",
            `img-src data: blob: ${connectOrigins}`,
            `connect-src ${connectOrigins}`,
            "frame-src 'self' data: blob:",
            'font-src data:',
          ].join('; '),
        },
      };
    }

    // Assets endpoint: POST (preferred, token in JSON body) or GET (header token; query token local-only).
    const assetMatch = /^\/sessions\/([^/]+)\/rounds\/(\d+)\/assets\/([^/]+)$/u.exec(pathname);
    if ((method === 'GET' || method === 'POST') && assetMatch !== null) {
      const sessionId = decodeURIComponent(assetMatch[1] ?? '');
      const round = Number(assetMatch[2]);
      const file = decodeURIComponent(assetMatch[3] ?? '');
      let bodyToken = '';
      if (method === 'POST' && request.body.byteLength > 0) {
        try {
          const parsed: unknown = JSON.parse(textDecoder.decode(request.body));
          if (isPlainRecord(parsed) && typeof parsed.token === 'string') {
            bodyToken = parsed.token;
          }
        } catch {
          return jsonRes(400, { ok: false, error: 'Invalid JSON' });
        }
      }
      const queryToken = isLocal ? (searchParams.get('token') ?? '') : '';
      const token = bodyToken || parseBearer(request.authorization) || queryToken;
      const auth = loadAuthenticatedSession(sessionId, token);
      if (
        auth === null ||
        !isValidRound(round) ||
        file === '.' ||
        file === '..' ||
        !ASSET_FILE_PATTERN.test(file)
      ) {
        return jsonRes(401, { ok: false });
      }
      const absPath = path.join(getRoundDir(sessionId, round), 'assets', file);
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
        return jsonRes(404, { ok: false });
      }
      const detectedMime = mimeFromPath(absPath);
      const isSafeRaster =
        detectedMime !== null &&
        detectedMime !== 'image/svg+xml' &&
        detectedMime.startsWith('image/');
      return {
        status: 200,
        contentType: isSafeRaster ? detectedMime : 'application/octet-stream',
        body: new Uint8Array(fs.readFileSync(absPath)),
        ...(!isSafeRaster && {
          extraHeaders: { 'Content-Disposition': 'attachment' },
        }),
      };
    }

    // Round API: /sessions/:id/rounds/:n/(state|draft|submit)
    const apiMatch = /^\/sessions\/([^/]+)\/rounds\/(\d+)\/(state|draft|submit)$/u.exec(pathname);
    if (apiMatch !== null) {
      const sessionId = decodeURIComponent(apiMatch[1] ?? '');
      const round = Number(apiMatch[2]);
      const action = apiMatch[3];

      let parsedBody: Record<string, unknown> | null = null;
      if (method === 'POST') {
        const rawText = textDecoder.decode(request.body);
        if (rawText.trim() !== '') {
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            return jsonRes(400, { ok: false, error: 'Invalid JSON' });
          }
          if (!isPlainRecord(parsed)) {
            return jsonRes(400, { ok: false, error: 'JSON body must be an object' });
          }
          parsedBody = parsed;
        } else {
          parsedBody = {};
        }
      }

      const bodyToken =
        parsedBody !== null && typeof parsedBody.token === 'string' ? parsedBody.token : '';
      const queryToken = isLocal ? (searchParams.get('token') ?? '') : '';
      const token = bodyToken || parseBearer(request.authorization) || queryToken;
      const auth = loadAuthenticatedSession(sessionId, token);
      if (auth === null || !isValidRound(round)) return jsonRes(401, { ok: false });

      const { sessionDir } = auth;
      const roundDir = getRoundDir(sessionId, round);
      if (!fs.existsSync(roundDir)) return jsonRes(404, { ok: false });

      const draftPath = path.join(roundDir, 'draft.json');
      const resultPath = path.join(roundDir, 'result.json');
      const submittedInternalPath = path.join(roundDir, 'submitted-internal.json');
      const assetsDir = path.join(roundDir, 'assets');

      if ((method === 'GET' || method === 'POST') && action === 'state') {
        const meta = readJsonSafe<SessionMeta>(path.join(sessionDir, 'meta.json')) ?? auth.meta;
        const draft = readJsonSafe<RoundDraft>(draftPath);
        const result = readJsonSafe<RoundResult>(resultPath);
        const submittedInternal = readJsonSafe<Record<string, unknown>>(submittedInternalPath);
        const status = getRoundStatus(meta, round, result);
        const prior =
          round > 1
            ? findLatestPriorRoundData(sessionId, round)
            : { prevAnswers: null, prevNotes: null, prevInternal: null };

        return jsonRes(200, {
          ok: true,
          session: sessionId,
          round,
          latestRound: meta.latestRound || 1,
          status,
          submittedAt: result?.submittedAt ?? null,
          notified: Boolean(result?.notified),
          draft,
          result,
          submittedInternal: result?.imported
            ? null
            : (submittedInternal ?? draft?.internal ?? null),
          prevAnswers: prior.prevAnswers,
          prevNotes: prior.prevNotes,
          prevInternal: prior.prevInternal,
        });
      }

      if (method === 'POST' && action === 'draft' && parsedBody !== null) {
        const body = parsedBody;
        return enqueueSession(sessionId, sessionDir, () => {
          const freshMeta =
            readJsonSafe<SessionMeta>(path.join(sessionDir, 'meta.json')) ?? auth.meta;
          const existingResult = readJsonSafe<RoundResult>(resultPath);
          const status = getRoundStatus(freshMeta, round, existingResult);
          if (status !== 'open') {
            return jsonRes(409, { ok: false, status, latestRound: freshMeta.latestRound || 1 });
          }

          const existingDraft = readJsonSafe<RoundDraft>(draftPath);
          const existingRev = Number(existingDraft?.rev ?? 0);
          const incomingBaseRev = Number(body.baseRev ?? 0);

          let internal: Record<string, unknown> | undefined;
          if (isPlainRecord(body.internal)) {
            try {
              const extracted = extractDataImages(body.internal, assetsDir, {
                prefix: 'draft',
                portableRound: round,
              });
              if (isPlainRecord(extracted.value)) {
                internal = extracted.value;
              }
            } catch (err) {
              return jsonRes(400, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }

          const nowIso = Temporal.Now.instant().toString();

          if (existingDraft !== null && incomingBaseRev < existingRev) {
            if (body.forceMerge === true) {
              const mergedAnswers: Record<string, unknown> = { ...existingDraft.answers };
              const mergedNotes: Record<string, string> = { ...existingDraft.notes };
              const mergedInternal: Record<string, unknown> = {
                ...(existingDraft.internal ?? {}),
              };
              const mergedTouched = new Set(existingDraft.touched);
              const incomingAnswers = isPlainRecord(body.answers) ? body.answers : {};
              const incomingNotes = toStringRecord(body.notes);

              for (const fieldName of toStringArray(body.dirtyFields)) {
                if (Object.hasOwn(incomingAnswers, fieldName)) {
                  mergedAnswers[fieldName] = incomingAnswers[fieldName];
                } else {
                  delete mergedAnswers[fieldName];
                }
                mergedTouched.add(fieldName);
                if (internal !== undefined && Object.hasOwn(internal, fieldName)) {
                  mergedInternal[fieldName] = internal[fieldName];
                } else if (
                  !isPlainRecord(body.internal) ||
                  !Object.hasOwn(body.internal, fieldName)
                ) {
                  delete mergedInternal[fieldName];
                }
              }

              for (const noteKey of toStringArray(body.dirtyNotes)) {
                if (Object.hasOwn(incomingNotes, noteKey)) {
                  mergedNotes[noteKey] = incomingNotes[noteKey] ?? '';
                } else {
                  delete mergedNotes[noteKey];
                }
              }

              const nextRev = existingRev + 1;
              const mergedDraft: RoundDraft = {
                rev: nextRev,
                answers: mergedAnswers,
                notes: mergedNotes,
                message:
                  body.dirtyMessage === true ? String(body.message ?? '') : existingDraft.message,
                touched: [...mergedTouched],
                untouched: existingDraft.untouched.filter(key => !mergedTouched.has(key)),
                ...(Object.keys(mergedInternal).length > 0 && { internal: mergedInternal }),
                updatedAt: nowIso,
              };
              writeJsonAtomic(draftPath, mergedDraft);
              return jsonRes(200, {
                ok: true,
                rev: nextRev,
                merged: true,
                updatedAt: mergedDraft.updatedAt,
              });
            }
            return jsonRes(200, { ok: true, stale: true, rev: existingRev, draft: existingDraft });
          }

          const nextRev = existingRev + 1;
          const nextDraft: RoundDraft = {
            rev: nextRev,
            answers: isPlainRecord(body.answers) ? body.answers : {},
            notes: toStringRecord(body.notes),
            message: typeof body.message === 'string' ? body.message : '',
            touched: toStringArray(body.touched),
            untouched: toStringArray(body.untouched),
            ...(internal !== undefined && { internal }),
            updatedAt: nowIso,
          };
          writeJsonAtomic(draftPath, nextDraft);
          return jsonRes(200, { ok: true, rev: nextRev, updatedAt: nextDraft.updatedAt });
        });
      }

      if (method === 'POST' && action === 'submit' && parsedBody !== null) {
        const body = parsedBody;
        return enqueueSession(sessionId, sessionDir, async () => {
          const freshMeta =
            readJsonSafe<SessionMeta>(path.join(sessionDir, 'meta.json')) ?? auth.meta;
          const existingResult = readJsonSafe<RoundResult>(resultPath);
          if (existingResult !== null) {
            if (!existingResult.notified) {
              const wake = await runT3ThreadSend(freshMeta, sessionId, round, deps.cliInvocation);
              if (wake.ok) {
                existingResult.notified = true;
                delete existingResult.notifyError;
              } else {
                existingResult.notifyError = wake.error;
              }
              writeJsonAtomic(resultPath, existingResult);
            }
            return jsonRes(200, {
              ok: true,
              alreadySubmitted: true,
              submittedAt: existingResult.submittedAt,
              notified: Boolean(existingResult.notified),
              ...(!existingResult.notified &&
                existingResult.notifyError !== undefined && {
                  notifyError: existingResult.notifyError,
                }),
            });
          }

          if (round < (freshMeta.latestRound || 1)) {
            return jsonRes(409, {
              ok: false,
              status: 'superseded',
              latestRound: freshMeta.latestRound || 1,
            });
          }

          let cleanAnswers: Record<string, unknown>;
          try {
            const extracted = extractDataImages(
              isPlainRecord(body.answers) ? body.answers : {},
              assetsDir,
              { prefix: 'img' },
            );
            cleanAnswers = isPlainRecord(extracted.value) ? extracted.value : {};
          } catch (err) {
            return jsonRes(400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }

          if (isPlainRecord(body.internal)) {
            try {
              const extracted = extractDataImages(body.internal, assetsDir, {
                prefix: 'draft',
                portableRound: round,
              });
              writeJsonAtomic(submittedInternalPath, extracted.value);
            } catch {
              // Best-effort snapshot of editable widget state.
            }
          }

          const submittedAt = Temporal.Now.instant().toString();
          const result: RoundResult = {
            v: 1,
            session: sessionId,
            round,
            answers: cleanAnswers,
            notes: toStringRecord(body.notes),
            message: typeof body.message === 'string' ? body.message : '',
            untouched: toStringArray(body.untouched),
            unanswered: toStringArray(body.unanswered),
            invalid: toStringRecord(body.invalid),
            submittedAt,
            notified: false,
          };
          writeJsonAtomic(resultPath, result);

          const latestMeta =
            readJsonSafe<SessionMeta>(path.join(sessionDir, 'meta.json')) ?? freshMeta;
          writeJsonAtomic(path.join(sessionDir, 'meta.json'), {
            ...latestMeta,
            updatedAt: submittedAt,
          });

          const wake = await runT3ThreadSend(latestMeta, sessionId, round, deps.cliInvocation);
          if (wake.ok) {
            result.notified = true;
            delete result.notifyError;
          } else {
            result.notifyError = wake.error;
          }
          writeJsonAtomic(resultPath, result);

          return jsonRes(200, {
            ok: true,
            submittedAt,
            notified: Boolean(result.notified),
            ...(!wake.ok && { notifyError: wake.error }),
          });
        });
      }
    }

    return jsonRes(404, { ok: false });
  };

  return { handle };
};
