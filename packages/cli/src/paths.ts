import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CALLBACK_ID_PATTERN,
  MACHINE_ID_PATTERN,
  MAX_RELAY_BODY_BYTES,
  SESSION_ID_PATTERN,
} from '@iui-for-t3code/protocol/relay';
import { getKitCss, getKitJs, PACKAGE_VERSION } from './kit-assets';

export const DEFAULT_PORT = 4180;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_BODY_BYTES = MAX_RELAY_BODY_BYTES;
export const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_IDLE_MS = 24 * 60 * 60 * 1000;
export const CALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_OPEN_CALLBACKS = 100;
export const MAX_STDOUT_BYTES = 64 * 1024;

export const getHomeDir = (): string => {
  const configured = process.env.IUI_FOR_T3CODE_HOME;
  if (!configured) return path.join(os.homedir(), '.iui-for-t3code');
  return path.isAbsolute(configured) ? configured : path.resolve(configured);
};

export const getPort = (): number => {
  const raw = process.env.IUI_FOR_T3CODE_PORT;
  if (!raw) return DEFAULT_PORT;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
    throw new Error(`Invalid IUI_FOR_T3CODE_PORT: ${raw}`);
  }
  return parsed;
};

export const getSessionsDir = (): string => path.join(getHomeDir(), 'sessions');
export const getCallbacksDir = (): string => path.join(getHomeDir(), 'callbacks');
export const getDaemonMetaPath = (): string => path.join(getHomeDir(), 'daemon.json');
export const getMachineIdPath = (): string => path.join(getHomeDir(), 'machine-id');
export const getConfigPath = (): string => path.join(getHomeDir(), 'config.json');

export const ensurePrivateDir = (dirPath: string): void => {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX permissions.
  }
};

export const writeFileAtomic = (
  filePath: string,
  content: string | Uint8Array,
  mode = 0o600,
): void => {
  ensurePrivateDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, content, { mode });
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // Ignore chmod failures on filesystems that do not support POSIX permissions.
  }
};

export const writeJsonAtomic = (filePath: string, data: unknown): void => {
  writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, 0o600);
};

export const readJsonSafe = <T = unknown>(filePath: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
};

export const isValidSessionId = (id: string): boolean => SESSION_ID_PATTERN.test(id);
export const isValidCallbackId = (id: string): boolean => CALLBACK_ID_PATTERN.test(id);

export const isValidRound = (round: number): boolean =>
  Number.isInteger(round) && round >= 1 && round <= 9999;

export const getSessionDir = (sessionId: string): string => {
  if (!isValidSessionId(sessionId)) throw new Error(`Invalid session id: ${sessionId}`);
  return path.join(getSessionsDir(), sessionId);
};

export const getCallbackDir = (callbackId: string): string => {
  if (!isValidCallbackId(callbackId)) throw new Error(`Invalid callback id: ${callbackId}`);
  return path.join(getCallbacksDir(), callbackId);
};

export const getRoundDir = (sessionId: string, round: number): string => {
  if (!isValidRound(round)) throw new Error(`Invalid round: ${round}`);
  return path.join(getSessionDir(sessionId), 'rounds', String(round));
};

export const generateSessionId = (): string => crypto.randomBytes(4).toString('hex');
export const generateCallbackId = (): string => `cb-${crypto.randomBytes(6).toString('hex')}`;
export const generateToken = (): string => crypto.randomBytes(24).toString('base64url');

export const timingSafeEqualStr = (left: string, right: string): boolean => {
  const bufLeft = Buffer.from(left);
  const bufRight = Buffer.from(right);
  if (bufLeft.length !== bufRight.length) return false;
  return crypto.timingSafeEqual(bufLeft, bufRight);
};

export const getOrCreateMachineId = (): string => {
  ensurePrivateDir(getHomeDir());
  const filePath = getMachineIdPath();
  if (fs.existsSync(filePath)) {
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (MACHINE_ID_PATTERN.test(existing)) return existing;
  }
  const machineId = crypto.randomBytes(16).toString('hex');
  writeFileAtomic(filePath, `${machineId}\n`, 0o600);
  return machineId;
};

export const rotateMachineId = (): string => {
  ensurePrivateDir(getHomeDir());
  const machineId = crypto.randomBytes(16).toString('hex');
  writeFileAtomic(getMachineIdPath(), `${machineId}\n`, 0o600);
  return machineId;
};

export const computeVersionHash = (): string => {
  const hash = crypto.createHash('sha256');
  hash.update(PACKAGE_VERSION);
  hash.update('\0');
  hash.update(getKitCss());
  hash.update('\0');
  hash.update(getKitJs());
  return hash.digest('hex').slice(0, 16);
};

/**
 * Cross-process per-session lockfile shared by the CLI and daemon to serialize session metadata
 * and result mutations safely.
 */
export const withSessionLock = async <T>(
  sessionDir: string,
  fn: () => Promise<T> | T,
  timeoutMs = 5000,
): Promise<T> => {
  ensurePrivateDir(sessionDir);
  const lockPath = path.join(sessionDir, '.lock');
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}:${Date.now()}\n`);
      fs.closeSync(fd);
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        const content = fs.readFileSync(lockPath, 'utf8').trim();
        const pid = Number(content.split(':')[0]);
        let isDead = false;
        if (pid > 0 && pid !== process.pid) {
          try {
            process.kill(pid, 0);
          } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException).code === 'ESRCH') isDead = true;
          }
        }
        if (isDead || Date.now() - stat.mtimeMs > 15_000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock was released concurrently; retry acquisition.
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring session lock: ${lockPath}`);
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Lock file already removed.
    }
  }
};

const pruneOldEntriesInDir = (rootDir: string, nowMs: number): number => {
  if (!fs.existsSync(rootDir)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(rootDir, entry.name);
    const meta = readJsonSafe<{ updatedAt?: string; receivedAt?: string; createdAt?: string }>(
      path.join(dir, 'meta.json'),
    );
    const isoTimestamp = meta?.updatedAt ?? meta?.receivedAt ?? meta?.createdAt;
    let timestampMs = 0;
    if (isoTimestamp) {
      try {
        timestampMs = Temporal.Instant.from(isoTimestamp).epochMilliseconds;
      } catch {
        timestampMs = 0;
      }
    }
    if (!timestampMs) {
      try {
        timestampMs = fs.statSync(dir).mtimeMs;
      } catch {
        continue;
      }
    }
    if (nowMs - timestampMs > PRUNE_AFTER_MS) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Best-effort pruning.
      }
    }
  }
  return removed;
};

export const pruneOldSessions = (nowMs: number = Date.now()): number =>
  pruneOldEntriesInDir(getSessionsDir(), nowMs);

export const pruneOldCallbacks = (nowMs: number = Date.now()): number =>
  pruneOldEntriesInDir(getCallbacksDir(), nowMs);

export const formatCappedJson = (obj: unknown, maxBytes: number = MAX_STDOUT_BYTES): string => {
  const full = JSON.stringify(obj, null, 2);
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full;
  const truncated = Buffer.from(full, 'utf8')
    .subarray(0, maxBytes - 128)
    .toString('utf8');
  return `${truncated}\n... [truncated at ${maxBytes} bytes; read the full file on disk]\n`;
};
