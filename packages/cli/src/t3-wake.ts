import { spawn } from 'node:child_process';
import { ensurePrivateDir, getHomeDir } from './paths';

const MAX_WAKE_OUTPUT_CHARS = 1000;
const WAKE_TIMEOUT_MS = 12_000;

export type T3WakeTarget = {
  readonly threadId: string;
  readonly t3CliPath: string;
  readonly t3Env: Record<string, string>;
};

export type T3WakeResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

export const runT3ThreadSend = (target: T3WakeTarget, message: string): Promise<T3WakeResult> => {
  if (process.env.IUI_FOR_T3CODE_NO_WAKE === '1') {
    return Promise.resolve({ ok: false, error: 'Wake disabled by NO_WAKE env' });
  }
  const { threadId, t3CliPath, t3Env } = target;
  const cliPath = t3CliPath || process.env.T3CODE_CLI_PATH || '';
  if (!threadId || !cliPath) {
    return Promise.resolve({ ok: false, error: 'Missing threadId or T3CODE_CLI_PATH' });
  }

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME || '',
    ...t3Env,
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
      child = spawn(cliPath, ['thread', 'send', threadId, message], {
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
    }, WAKE_TIMEOUT_MS);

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
