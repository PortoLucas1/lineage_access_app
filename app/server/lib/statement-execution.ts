import type { Request } from 'express';
import { identityAttempts, type IdentityAttempt } from './auth.js';

type StatementResponse = {
  statement_id: string;
  status: {
    state: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'CLOSED';
    error?: { message?: string };
  };
  result?: {
    data_array?: unknown[][];
  };
};

export function workspaceHost(): string {
  const raw = (process.env.DATABRICKS_HOST ?? '').replace(/\/+$/, '');
  if (!raw) throw new Error('DATABRICKS_HOST is not configured');
  return raw.startsWith('http') ? raw : `https://${raw}`;
}

export function sqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

/** Errors that mean "this identity can't read it" — worth retrying as the next identity. */
function isPermissionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b(401|403)\b|PERMISSION|INSUFFICIENT|not authorized|does not have|access denied/i.test(message);
}

/**
 * Runs a SQL statement through the identity policy (see lib/auth.ts). The first
 * identity that is not denied wins; a permission failure moves to the next one.
 */
export async function executeStatement(
  req: Request,
  statement: string,
  timeoutMs = 60_000,
): Promise<unknown[][]> {
  const warehouseId = process.env.DATABRICKS_WAREHOUSE_ID;
  if (!warehouseId) throw new Error('DATABRICKS_WAREHOUSE_ID is not configured');

  const attempts = await identityAttempts(req);
  if (!attempts.length) throw new Error('No Databricks identity available for this request');
  let lastError: unknown = null;
  for (const attempt of attempts) {
    try {
      return await executeWith(attempt, warehouseId, statement, timeoutMs);
    } catch (error) {
      lastError = error;
      if (!isPermissionError(error)) throw error;
      console.warn(`[sql] ${attempt.label} identity lacks permission — trying next identity`);
    }
  }
  throw lastError;
}

async function executeWith(
  attempt: IdentityAttempt,
  warehouseId: string,
  statement: string,
  timeoutMs: number,
): Promise<unknown[][]> {
  const headers = new Headers(attempt.headers);
  headers.set('Content-Type', 'application/json');
  const host = workspaceHost();
  const response = await fetch(`${host}/api/2.0/sql/statements`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      warehouse_id: warehouseId,
      statement,
      wait_timeout: '30s',
      on_wait_timeout: 'CONTINUE',
      disposition: 'INLINE',
      format: 'JSON_ARRAY',
    }),
  });
  if (!response.ok) {
    throw new Error(`Statement Execution API returned ${response.status}: ${await response.text()}`);
  }

  let body = (await response.json()) as StatementResponse;
  const deadline = Date.now() + timeoutMs;
  while (body.status.state === 'PENDING' || body.status.state === 'RUNNING') {
    if (Date.now() >= deadline) throw new Error('Databricks SQL query timed out');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const poll = await fetch(
      `${host}/api/2.0/sql/statements/${encodeURIComponent(body.statement_id)}`,
      { headers },
    );
    if (!poll.ok) {
      throw new Error(`Statement status returned ${poll.status}: ${await poll.text()}`);
    }
    body = (await poll.json()) as StatementResponse;
  }

  if (body.status.state !== 'SUCCEEDED') {
    throw new Error(body.status.error?.message ?? `Databricks SQL query ${body.status.state}`);
  }
  return body.result?.data_array ?? [];
}
