import { constantTimeEqual, sha256Hex } from '@iui-for-t3code/protocol/relay';
import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';

export const DEFAULT_POLAR_API_URL = 'https://api.polar.sh';
export const POLAR_CACHE_TTL_MS = 60 * 60 * 1000;
export const POLAR_NEGATIVE_CACHE_TTL_MS = 60 * 1000;
export const POLAR_UNREACHABLE_GRACE_MS = 24 * 60 * 60 * 1000;
export const POLAR_SOCKET_REAUTH_MS = 6 * 60 * 60 * 1000;
const MIN_POLAR_KEY_LENGTH = 16;
const MAX_POLAR_KEY_LENGTH = 256;
const PLAUSIBLE_POLAR_KEY_RE = /^[\x21-\x7e]+$/u;

export const isPlausiblePolarKey = (token: string): boolean =>
  token.length >= MIN_POLAR_KEY_LENGTH &&
  token.length <= MAX_POLAR_KEY_LENGTH &&
  PLAUSIBLE_POLAR_KEY_RE.test(token);

export type AuthConfig = {
  readonly relayToken?: string;
  readonly polarApiUrl: string;
  readonly polarOrganizationId?: string;
  readonly polarBenefitIds: readonly string[];
};

export type AuthKind = 'static' | 'polar';

export type AuthResult =
  | {
      readonly ok: true;
      readonly kind: AuthKind;
      readonly ownerKeyHash: string;
      readonly revalidateAfterMs: number;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 503;
      readonly error: string;
    };

export const AuthCacheEntrySchema = Schema.Struct({
  status: Schema.Literals(['granted', 'rejected']),
  checkedAtMs: Schema.Number,
  expiresAtMs: Schema.NullOr(Schema.Number),
});
export type AuthCacheEntry = typeof AuthCacheEntrySchema.Type;

export type AuthCacheStore = {
  readonly get: (ownerKeyHash: string) => Promise<AuthCacheEntry | null>;
  readonly put: (ownerKeyHash: string, entry: AuthCacheEntry) => Promise<void>;
};

const ValidatedPolarKeySchema = Schema.Struct({
  status: Schema.String,
  expires_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

type PolarValidation =
  | { readonly kind: 'granted'; readonly expiresAtMs: number | null }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'unavailable' };

export const parseAuthConfig = (env: {
  readonly RELAY_TOKEN?: string;
  readonly POLAR_API_URL?: string;
  readonly POLAR_ORGANIZATION_ID?: string;
  readonly POLAR_BENEFIT_ID?: string;
}): AuthConfig => {
  const relayToken = env.RELAY_TOKEN?.trim() || undefined;
  const polarOrganizationId = env.POLAR_ORGANIZATION_ID?.trim() || undefined;
  const polarBenefitIds = (env.POLAR_BENEFIT_ID ?? '')
    .split(',')
    .map(id => id.trim())
    .filter(id => id.length > 0);
  const polarApiUrl = (env.POLAR_API_URL?.trim() || DEFAULT_POLAR_API_URL).replace(/\/+$/u, '');
  return {
    ...(relayToken !== undefined && { relayToken }),
    polarApiUrl,
    ...(polarOrganizationId !== undefined && { polarOrganizationId }),
    polarBenefitIds,
  };
};

export const extractBearerToken = (authorizationHeader: string | null): string | null => {
  if (authorizationHeader === null) return null;
  const match = /^Bearer\s+(.+)$/iu.exec(authorizationHeader.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
};

const parseExpiresAtMs = (expiresAt: string | null | undefined): number | null => {
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return null;
  try {
    return Temporal.Instant.from(expiresAt).epochMilliseconds;
  } catch {
    return null;
  }
};

const validatePolarBenefit = async ({
  key,
  polarApiUrl,
  organizationId,
  benefitId,
  fetchFn,
}: {
  readonly key: string;
  readonly polarApiUrl: string;
  readonly organizationId: string;
  readonly benefitId: string;
  readonly fetchFn: typeof fetch;
}): Promise<PolarValidation> => {
  let response: Response;
  try {
    response = await fetchFn(`${polarApiUrl}/v1/customer-portal/license-keys/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        key,
        organization_id: organizationId,
        benefit_id: benefitId,
      }),
    });
  } catch {
    return { kind: 'unavailable' };
  }

  if (response.status === 429 || response.status >= 500) {
    return { kind: 'unavailable' };
  }
  if ([400, 403, 404, 422].includes(response.status)) {
    return { kind: 'rejected' };
  }
  if (!response.ok) return { kind: 'unavailable' };

  const json: unknown = await response.json().catch(() => null);
  const decoded = Schema.decodeUnknownOption(ValidatedPolarKeySchema)(json);
  if (Option.isNone(decoded)) return { kind: 'unavailable' };
  if (decoded.value.status !== 'granted') return { kind: 'rejected' };
  return { kind: 'granted', expiresAtMs: parseExpiresAtMs(decoded.value.expires_at) };
};

const validatePolarKey = async ({
  key,
  polarApiUrl,
  organizationId,
  benefitIds,
  fetchFn,
}: {
  readonly key: string;
  readonly polarApiUrl: string;
  readonly organizationId: string;
  readonly benefitIds: readonly string[];
  readonly fetchFn: typeof fetch;
}): Promise<PolarValidation> => {
  for (const benefitId of benefitIds) {
    const outcome = await validatePolarBenefit({
      key,
      polarApiUrl,
      organizationId,
      benefitId,
      fetchFn,
    });
    if (outcome.kind !== 'rejected') return outcome;
  }
  return { kind: 'rejected' };
};

export const createMemoryAuthCache = (): AuthCacheStore => {
  const entries = new Map<string, AuthCacheEntry>();
  return {
    get: async hash => entries.get(hash) ?? null,
    put: async (hash, entry) => {
      entries.set(hash, entry);
    },
  };
};

export const verifyDaemonBearerToken = async ({
  token,
  config,
  cache,
  nowMs,
  fetchFn = fetch,
}: {
  readonly token: string | null;
  readonly config: AuthConfig;
  readonly cache: AuthCacheStore;
  readonly nowMs: number;
  readonly fetchFn?: typeof fetch;
}): Promise<AuthResult> => {
  const hasStatic = config.relayToken !== undefined;
  const hasPolar = config.polarOrganizationId !== undefined && config.polarBenefitIds.length > 0;

  if (!hasStatic && !hasPolar) {
    return { ok: false, status: 503, error: 'Relay auth is not configured' };
  }
  if (token === null) {
    return { ok: false, status: 401, error: 'Missing relay authorization token' };
  }

  const ownerKeyHash = await sha256Hex(token);

  if (config.relayToken !== undefined && (await constantTimeEqual(token, config.relayToken))) {
    return {
      ok: true,
      kind: 'static',
      ownerKeyHash,
      revalidateAfterMs: Number.POSITIVE_INFINITY,
    };
  }

  if (!hasPolar || config.polarOrganizationId === undefined) {
    return { ok: false, status: 401, error: 'Invalid relay token' };
  }
  if (!isPlausiblePolarKey(token)) {
    return { ok: false, status: 401, error: 'Invalid or inactive license key' };
  }

  const cached = await cache.get(ownerKeyHash);
  if (cached !== null) {
    if (cached.status === 'granted') {
      const notExpired = cached.expiresAtMs === null || nowMs < cached.expiresAtMs;
      if (notExpired && nowMs - cached.checkedAtMs < POLAR_CACHE_TTL_MS) {
        const reauthAt =
          cached.expiresAtMs === null
            ? nowMs + POLAR_SOCKET_REAUTH_MS
            : Math.min(cached.expiresAtMs, nowMs + POLAR_SOCKET_REAUTH_MS);
        return { ok: true, kind: 'polar', ownerKeyHash, revalidateAfterMs: reauthAt };
      }
    } else if (nowMs - cached.checkedAtMs < POLAR_NEGATIVE_CACHE_TTL_MS) {
      return { ok: false, status: 401, error: 'Invalid or inactive license key' };
    }
  }

  const validation = await validatePolarKey({
    key: token,
    polarApiUrl: config.polarApiUrl,
    organizationId: config.polarOrganizationId,
    benefitIds: config.polarBenefitIds,
    fetchFn,
  });

  if (validation.kind === 'granted') {
    const expired = validation.expiresAtMs !== null && nowMs >= validation.expiresAtMs;
    if (expired) {
      await cache.put(ownerKeyHash, { status: 'rejected', checkedAtMs: nowMs, expiresAtMs: null });
      return { ok: false, status: 401, error: 'License key has expired' };
    }
    await cache.put(ownerKeyHash, {
      status: 'granted',
      checkedAtMs: nowMs,
      expiresAtMs: validation.expiresAtMs,
    });
    const reauthAt =
      validation.expiresAtMs === null
        ? nowMs + POLAR_SOCKET_REAUTH_MS
        : Math.min(validation.expiresAtMs, nowMs + POLAR_SOCKET_REAUTH_MS);
    return { ok: true, kind: 'polar', ownerKeyHash, revalidateAfterMs: reauthAt };
  }

  if (validation.kind === 'rejected') {
    await cache.put(ownerKeyHash, { status: 'rejected', checkedAtMs: nowMs, expiresAtMs: null });
    return { ok: false, status: 401, error: 'Invalid or inactive license key' };
  }

  // Polar unreachable or 429: honor a recently granted cache entry within the 24h grace window.
  if (
    cached !== null &&
    cached.status === 'granted' &&
    nowMs - cached.checkedAtMs < POLAR_UNREACHABLE_GRACE_MS &&
    (cached.expiresAtMs === null || nowMs < cached.expiresAtMs)
  ) {
    return {
      ok: true,
      kind: 'polar',
      ownerKeyHash,
      revalidateAfterMs: nowMs + POLAR_CACHE_TTL_MS,
    };
  }

  return { ok: false, status: 503, error: 'License verification temporarily unavailable' };
};
