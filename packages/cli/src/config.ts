import crypto from 'node:crypto';
import fs from 'node:fs';
import { DEFAULT_RELAY_URL } from '@iui-for-t3code/protocol/relay';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import { getConfigPath, writeJsonAtomic } from './paths';

export const StoredConfigSchema = Schema.Struct({
  publicUrl: Schema.optionalKey(Schema.String),
  relayUrl: Schema.optionalKey(Schema.String),
  relayToken: Schema.optionalKey(Schema.String),
});
export type StoredConfig = typeof StoredConfigSchema.Type;

export type ConfigKey = 'public-url' | 'relay-url' | 'relay-token';

export const CONFIG_KEY_TO_FIELD: Record<ConfigKey, keyof StoredConfig> = {
  'public-url': 'publicUrl',
  'relay-url': 'relayUrl',
  'relay-token': 'relayToken',
};

export type ResolvedConfig = {
  readonly publicUrl: string | undefined;
  readonly publicHost: string | undefined;
  readonly relayUrl: string | undefined;
  readonly relayToken: string | undefined;
  readonly relayEnabled: boolean;
};

export const normalizeHttpBaseUrl = (raw: string, label: string): string => {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}: expected an http(s) URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label}: protocol must be http: or https:.`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid ${label}: base URL must not include a query or fragment.`);
  }
  return parsed.toString().replace(/\/+$/u, '');
};

export const readStoredConfig = (): StoredConfig => {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) return {};
  const raw = fs.readFileSync(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Corrupt config file (invalid JSON): ${configPath}`);
  }
  const decoded = Schema.decodeUnknownOption(StoredConfigSchema)(parsed);
  if (Option.isNone(decoded)) {
    throw new Error(`Invalid config schema in ${configPath}`);
  }
  return decoded.value;
};

export const writeStoredConfig = (config: StoredConfig): void => {
  writeJsonAtomic(getConfigPath(), config);
};

export const resolveRuntimeConfig = (
  stored: StoredConfig = readStoredConfig(),
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConfig => {
  const rawPublicUrl = env.IUI_FOR_T3CODE_PUBLIC_URL?.trim() || stored.publicUrl?.trim() || '';
  const rawRelayUrl = env.IUI_FOR_T3CODE_RELAY_URL?.trim() || stored.relayUrl?.trim() || '';
  const rawRelayToken = env.IUI_FOR_T3CODE_RELAY_TOKEN?.trim() || stored.relayToken?.trim() || '';

  const publicUrl = rawPublicUrl ? normalizeHttpBaseUrl(rawPublicUrl, 'public-url') : undefined;
  const publicHost = publicUrl ? new URL(publicUrl).host.toLowerCase() : undefined;
  const relayToken = rawRelayToken || undefined;
  const relayUrl = (() => {
    if (rawRelayUrl) return normalizeHttpBaseUrl(rawRelayUrl, 'relay-url');
    if (relayToken !== undefined) return DEFAULT_RELAY_URL;
    return undefined;
  })();

  return {
    publicUrl,
    publicHost,
    relayUrl,
    relayToken,
    relayEnabled: relayUrl !== undefined && relayToken !== undefined,
  };
};

export const computeConfigHash = (config: ResolvedConfig): string => {
  const hash = crypto.createHash('sha256');
  hash.update(config.publicUrl ?? '');
  hash.update('\0');
  hash.update(config.relayUrl ?? '');
  hash.update('\0');
  hash.update(config.relayToken ?? '');
  return hash.digest('hex').slice(0, 16);
};

export const redactTokenForDisplay = (token: string | undefined): string | null => {
  if (token === undefined || token === '') return null;
  const digest = crypto.createHash('sha256').update(token).digest('hex').slice(0, 8);
  return `configured (sha256:${digest})`;
};
