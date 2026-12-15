import type { Request } from 'express';
import { getExecutionContext } from '@databricks/appkit';

/**
 * Build the Authorization header for an outbound Databricks call.
 *
 * - Prod: Databricks Apps injects `x-forwarded-access-token` for OBO — use it
 *   so the call is attributed to the viewing user (MLflow traces, audit logs,
 *   UC permissions).
 * - Dev / no forwarded token: delegate to the SDK's auth chain via the
 *   current WorkspaceClient. This picks up the CLI profile, handles OAuth
 *   refresh automatically (no more 1-hour token expiry), works with service
 *   principal creds, Azure CLI, etc. — whatever the user's local config is.
 *
 * ── Keep this DUMB — no service-principal / oauth-m2m special-casing here ────
 * When this app runs against a REMOTE TARGET workspace (cross-workspace deploy),
 * the launcher authenticates it as the deployer service principal purely via
 * ENV: it sets DATABRICKS_AUTH_TYPE=oauth-m2m + DATABRICKS_CLIENT_ID/SECRET +
 * DATABRICKS_HOST for the target and REMOVES DATABRICKS_TOKEN from the child's
 * env. So the SDK's default credential chain (below) resolves oauth-m2m on its
 * own — every path in this app (this helper, execSql, mlflow, warehouse, the
 * Lakebase pool) authenticates correctly with ZERO app-side auth logic. Do NOT
 * re-introduce a pinned WorkspaceClient here: the env is the single source of
 * truth (see the generator's core/auth.py). An earlier fix pinned oauth-m2m in
 * this file to work around a PRESENT-but-empty DATABRICKS_TOKEN; that empty
 * token is no longer injected, so the workaround is unnecessary and would only
 * risk drift between this file and its ~10 shipped copies.
 *
 * Callers do `const headers = await authHeaders(req); h.set('Content-Type', ...)`
 * and pass `headers` straight to `fetch()`.
 */
export async function authHeaders(req: Request): Promise<Headers> {
  const h = new Headers();
  const userToken = req.headers['x-forwarded-access-token'] as string | undefined;
  if (userToken) {
    h.set('Authorization', `Bearer ${userToken}`);
    return h;
  }
  return appAuthHeaders();
}

/**
 * Authenticate as the Databricks App service principal.
 *
 * Use this only for workspace APIs that do not support Apps OBO scopes, such
 * as Unity Catalog's effective-permissions endpoint and workspace SCIM
 * identity listing. The caller remains protected by the App's own
 * authenticated route.
 */
export async function appAuthHeaders(): Promise<Headers> {
  const h = new Headers();
  const { client } = getExecutionContext();
  await client.config.authenticate(h);
  return h;
}

// ─────────────────────────────────────────────────────────────────────────────
// Identity policy for Unity Catalog reads.
//
// Problem this solves: a single identity (the app SP) decides what every viewer
// can see, so a missing grant on the SP surfaces as a 500/503 for *everyone*.
// Each UC read now goes through an ordered list of identities and moves to the
// next one only when the current one is denied (401/403, or a permission error
// inside a SQL statement). Modes (env UC_IDENTITY_MODE):
//
//   app_then_user (default) — app SP first, viewer's OBO token as fallback.
//                             Matches "have the user as a fallback". Note: this
//                             can show a viewer objects their own token could
//                             NOT read (whatever the SP can read).
//   user_then_app           — viewer's OBO token first, SP fallback. Never shows
//                             more than the viewer can read through their token,
//                             but SP fallback can still show objects the viewer
//                             lacks rights to (strictly-governed alternative).
//   user_only               — viewer's OBO token only (strictest; needs the user
//                             to hold BROWSE/USE/SELECT on what they open).
//   app_only                — legacy behaviour: SP only.
// ─────────────────────────────────────────────────────────────────────────────

export type UcIdentityMode = 'app_then_user' | 'user_then_app' | 'user_only' | 'app_only';
export type IdentityLabel = 'app' | 'user';

const MODES: UcIdentityMode[] = ['app_then_user', 'user_then_app', 'user_only', 'app_only'];

export function ucIdentityMode(): UcIdentityMode {
  const raw = (process.env.UC_IDENTITY_MODE ?? '').trim() as UcIdentityMode;
  return MODES.includes(raw) ? raw : 'app_then_user';
}

export type IdentityAttempt = { label: IdentityLabel; headers: Headers };

/** Ordered identities to try for this request, per the configured mode. */
export async function identityAttempts(req?: Request): Promise<IdentityAttempt[]> {
  const mode = ucIdentityMode();
  const userToken = req?.headers['x-forwarded-access-token'] as string | undefined;
  const userAttempt: IdentityAttempt | null = userToken
    ? { label: 'user', headers: new Headers({ Authorization: `Bearer ${userToken}` }) }
    : null;
  const appAttempt = async (): Promise<IdentityAttempt | null> => {
    try {
      return { label: 'app', headers: await appAuthHeaders() };
    } catch {
      return null;
    }
  };

  const order: Array<'app' | 'user'> =
    mode === 'app_then_user' ? ['app', 'user']
    : mode === 'user_then_app' ? ['user', 'app']
    : mode === 'user_only' ? ['user']
    : ['app'];

  const out: IdentityAttempt[] = [];
  for (const who of order) {
    const attempt = who === 'user' ? userAttempt : await appAttempt();
    if (attempt) out.push(attempt);
  }
  return out;
}

/** True when a REST response means "this identity lacks permission" (try next). */
export function isDeniedStatus(status: number): boolean {
  return status === 401 || status === 403;
}

/**
 * fetch() through the identity policy. Returns the first non-denied response,
 * or the last denied one so the caller can surface the real upstream message.
 */
export async function fetchWithIdentityPolicy(
  req: Request | undefined,
  url: string,
  init: { method?: string; body?: string; timeoutMs?: number; extraHeaders?: Record<string, string> } = {},
): Promise<{ response: Response; identity: IdentityLabel | null }> {
  const attempts = await identityAttempts(req);
  if (!attempts.length) throw new Error('No Databricks identity available for this request');
  let last: { response: Response; identity: IdentityLabel | null } | null = null;
  for (const attempt of attempts) {
    const headers = new Headers(attempt.headers);
    for (const [k, v] of Object.entries(init.extraHeaders ?? {})) headers.set(k, v);
    if (init.body) headers.set('Content-Type', 'application/json');
    const response = await fetch(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body,
      signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
    });
    last = { response, identity: attempt.label };
    if (!isDeniedStatus(response.status)) return last;
    console.warn(`[auth] ${attempt.label} identity denied (${response.status}) for ${new URL(url).pathname}`);
  }
  return last!;
}
