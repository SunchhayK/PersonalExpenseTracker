import crypto from 'node:crypto';

/**
 * Constant-time string comparison using SHA-256 digests so token length never leaks via timing.
 */
export function safeEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Validates either `Authorization: Bearer <token>` or `x-api-key: <token>`.
 */
export function verifyApiToken(
  headers: Record<string, string | string[] | undefined>,
  expectedToken: string,
): boolean {
  if (!expectedToken) {
    return false;
  }

  const authHeader = Array.isArray(headers.authorization)
    ? headers.authorization[0]
    : headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const provided = authHeader.slice('Bearer '.length).trim();
    return safeEqual(provided, expectedToken);
  }

  const apiKeyHeader = Array.isArray(headers['x-api-key'])
    ? headers['x-api-key'][0]
    : headers['x-api-key'];
  if (apiKeyHeader) {
    return safeEqual(apiKeyHeader.trim(), expectedToken);
  }

  return false;
}

/**
 * Checks that a Telegram message or callback comes from the single owner user ID.
 */
export function isAllowedTelegramUser(
  userId: number | undefined,
  allowedUserId: number,
): boolean {
  return typeof userId === 'number' && Number.isSafeInteger(userId) && userId === allowedUserId;
}

/**
 * Creates a short-lived HMAC-signed token for browser flows like the one-time Plaid Link page.
 */
export function createSignedLinkToken(
  secret: string,
  purpose: string,
  ttlSeconds = 600,
): string {
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = `${purpose}.${expiresAt}.${nonce}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export interface SignedLinkTokenInfo {
  purpose: string;
  expiresAt: number;
  nonce: string;
}

export function extractSignedLinkTokenInfo(
  token: string | null | undefined,
  secret: string,
  expectedPurpose: string,
): SignedLinkTokenInfo | null {
  if (!token || !secret || !expectedPurpose) return null;
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const [purpose, expiresStr, nonce, sig] = parts;
  if (!purpose || !expiresStr || !nonce || !sig) return null;
  if (purpose !== expectedPurpose) return null;
  if (!/^\d+$/.test(expiresStr)) return null;

  const expiresAt = Number(expiresStr);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) {
    return null;
  }

  const payload = `${purpose}.${expiresStr}.${nonce}`;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  if (!safeEqual(sig, expectedSig)) {
    return null;
  }

  return { purpose, expiresAt, nonce };
}

export function verifySignedLinkToken(
  token: string | null | undefined,
  secret: string,
  expectedPurpose: string,
): boolean {
  return extractSignedLinkTokenInfo(token, secret, expectedPurpose) !== null;
}
