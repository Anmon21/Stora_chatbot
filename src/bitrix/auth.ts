import type { Config } from '../config.js';
import type { Pool } from '../db/index.js';
import type { Logger } from '../logger.js';
import { OUTBOUND_TIMEOUT_MS } from '../timeouts.js';

export type BitrixAuth = {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  domain: string;
  memberId: string;
  applicationToken: string;
};

type Row = {
  access_token: string; refresh_token: string; expires_at: Date;
  domain: string; member_id: string; application_token: string;
};

export async function loadAuth(pool: Pool): Promise<BitrixAuth | null> {
  const r = await pool.query<Row>('SELECT * FROM bitrix_auth WHERE id = 1');
  const row = r.rows[0];
  if (!row) return null;
  return {
    accessToken: row.access_token, refreshToken: row.refresh_token, expiresAt: row.expires_at,
    domain: row.domain, memberId: row.member_id, applicationToken: row.application_token,
  };
}

export async function saveAuth(pool: Pool, a: BitrixAuth): Promise<void> {
  await pool.query(
    `INSERT INTO bitrix_auth (id, access_token, refresh_token, expires_at, domain, member_id, application_token)
     VALUES (1,$1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET access_token=$1, refresh_token=$2, expires_at=$3,
       domain=$4, member_id=$5, application_token=$6`,
    [a.accessToken, a.refreshToken, a.expiresAt, a.domain, a.memberId, a.applicationToken],
  );
}

type OAuthResponse = {
  access_token?: string; refresh_token?: string; expires_in?: number; expires?: number;
  error?: string; error_description?: string;
};

/**
 * Refreshes via GET https://oauth.bitrix.info/oauth/token/?grant_type=refresh_token...
 * The response contains a NEW refresh_token which replaces the old one.
 */
export async function refreshAuth(
  cfg: Config, pool: Pool, log: Logger, current: BitrixAuth,
  onFailure?: (err: Error) => void, fetchImpl: typeof fetch = fetch,
): Promise<BitrixAuth> {
  const u = new URL('https://oauth.bitrix.info/oauth/token/');
  u.searchParams.set('grant_type', 'refresh_token');
  u.searchParams.set('client_id', cfg.BITRIX_CLIENT_ID);
  u.searchParams.set('client_secret', cfg.BITRIX_CLIENT_SECRET);
  u.searchParams.set('refresh_token', current.refreshToken);
  try {
    const res = await fetchImpl(u, { signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS) });
    const j = (await res.json()) as OAuthResponse;
    if (!res.ok || !j.access_token || !j.refresh_token) {
      throw new Error(`Bitrix24 token refresh failed: ${j.error ?? res.status} ${j.error_description ?? ''}`.trim());
    }
    const next: BitrixAuth = {
      ...current,
      accessToken: j.access_token,
      refreshToken: j.refresh_token,
      expiresAt: j.expires ? new Date(j.expires * 1000) : new Date(Date.now() + (j.expires_in ?? 3600) * 1000),
    };
    await saveAuth(pool, next);
    log.info('bitrix token refreshed');
    return next;
  } catch (e) {
    log.error({ err: (e as Error).message }, 'bitrix token refresh failed');
    onFailure?.(e as Error);
    throw e;
  }
}
