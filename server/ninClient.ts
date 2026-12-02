// 2AM Connect NIN lookup: POST {base}/v1/verify/raw-nin with a Bearer key.
// The response carries the whole NIMC record (photo, address and more). Only the fields needed to compare identity
// are kept; everything else is dropped here and never leaves this function.
import type { NinRecord } from './ninCore';

export class NinProviderError extends Error {
  code: string; // not_configured | provider_auth | client_suspended | client_not_approved | scope_not_permitted | provider_balance | bad_request | busy | not_found | rate_limited | provider_down | bad_response
  status: number;
  constructor(code: string, status = 0) {
    super(code);
    this.name = 'NinProviderError';
    this.code = code;
    this.status = status;
  }
}

type Env = Record<string, string | undefined>;

export function ninConfig(env: Env = process.env) {
  const key = (env.TWOAM_API_KEY || '').trim();
  // The reason must be one of the keys from GET /v1/verify/request-reasons and must describe our real purpose.
  const reason = (env.TWOAM_REQUEST_REASON || '').trim();
  const baseUrl = (env.TWOAM_API_URL || 'https://nin-api.2am.ng').trim().replace(/\/+$/, '');
  return { key, reason, baseUrl, enabled: Boolean(key && reason) };
}

export async function lookupNin(args: {
  nin: string; idempotencyKey?: string; env?: Env; fetchImpl?: typeof fetch; timeoutMs?: number;
}): Promise<NinRecord> {
  const { nin, idempotencyKey, env = process.env, fetchImpl = fetch, timeoutMs = 15000 } = args;
  const cfg = ninConfig(env);
  if (!cfg.enabled) throw new NinProviderError('not_configured');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}/v1/verify/raw-nin`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.key}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify({ nin, requestReason: cfg.reason }),
      signal: ctrl.signal,
    });
  } catch (e: any) {
    // Why the call never got an answer: timeout, DNS or connection. Host and error name only, never the key or the NIN.
    let host = '';
    try { host = new URL(cfg.baseUrl).host; } catch { host = 'invalid-url'; }
    const cause = e?.cause?.code || e?.code || '';
    console.warn(`[nin] could not reach 2AM at ${host}: ${e?.name || 'Error'}${cause ? ` ${cause}` : ''}`);
    throw new NinProviderError('provider_down');
  } finally {
    clearTimeout(timer);
  }

  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok || body?.status === false) {
    // 2AM's error envelope: { status:false, code, message, errorCode }. errorCode is the reliable signal.
    const ec = typeof body?.errorCode === 'string' ? body.errorCode : '';
    console.warn(`[nin] 2AM answered ${res.status}${ec ? ` ${ec}` : ''}`); // codes only, never the NIN or the record
    const byCode: Record<string, string> = {
      missing_api_key: 'provider_auth',
      invalid_api_key: 'provider_auth',
      client_suspended: 'client_suspended',
      client_not_approved: 'client_not_approved', // a live key before KYB approval
      scope_not_permitted: 'scope_not_permitted', // the key is not scoped for raw-nin
      insufficient_balance: 'provider_balance',
      validation_failed: 'bad_request', // usually a requestReason that is not one of the keys from /v1/verify/request-reasons
      verification_in_progress: 'busy',
      idempotency_key_conflict: 'busy',
      upstream_rejected: 'not_found', // NIMC rejected this NIN (unknown, suspended)
      upstream_unavailable: 'provider_down', // NIMC unreachable, no charge
    };
    if (byCode[ec]) throw new NinProviderError(byCode[ec], res.status);
    if (res.status === 401 || res.status === 403) throw new NinProviderError('provider_auth', res.status);
    if (res.status === 402) throw new NinProviderError('provider_balance', res.status);
    if (res.status === 404) throw new NinProviderError('not_found', res.status);
    if (res.status === 429) throw new NinProviderError('rate_limited', res.status);
    if (res.status >= 500) throw new NinProviderError('provider_down', res.status);
    throw new NinProviderError('bad_response', res.status);
  }

  if (!body || typeof body !== 'object') {
    console.warn(`[nin] 2AM answered ${res.status} with a body that is not JSON`);
    throw new NinProviderError('bad_response', res.status);
  }
  // 2AM wraps the result twice: body.data is the transaction ({ requestId, status, data }) and body.data.data is the NIMC record.
  const tx = body.data && typeof body.data === 'object' ? body.data : body;
  const b = tx.data && typeof tx.data === 'object' ? tx.data : tx;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const record: NinRecord = {
    firstName: str(b.firstName),
    lastName: str(b.lastName),
    middleName: str(b.middleName),
    dateOfBirth: str(b.dateOfBirth),
    requestId: (str(b.requestId) || str(tx.requestId)).slice(0, 64),
  };
  if (!record.firstName || !record.lastName || !record.dateOfBirth) {
    // Field names only, never values: shows which keys 2AM sent.
    console.warn(`[nin] 2AM record is missing a field; keys received: ${Object.keys(b).join(',')}`);
    throw new NinProviderError('bad_response', res.status);
  }
  return record;
}
