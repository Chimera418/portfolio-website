import crypto from 'node:crypto';

export const ARCADE_SESSION_COOKIE = 'chimera_arcade_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 365; // 1 year

/**
 * Extract the client IP strictly from trusted edge/adapter sources.
 * Never trusts raw client-spoofable X-Forwarded-For headers.
 */
export function getTrustedClientIp(request: Request, clientAddress?: string): string {
  // Vercel overwrites x-vercel-forwarded-for at the edge, so clients cannot spoof it.
  const vercelForwardedFor = request.headers.get('x-vercel-forwarded-for');
  if (vercelForwardedFor) {
    const first = vercelForwardedFor.split(',')[0]?.trim();
    if (first) return first;
  }

  // Cloudflare edge header if proxied through CF
  const cfConnectingIp = request.headers.get('cf-connecting-ip')?.trim();
  if (cfConnectingIp) return cfConnectingIp;

  if (clientAddress && clientAddress.trim()) {
    return clientAddress.trim();
  }

  return 'unknown';
}

/**
 * HTML-escape untrusted text for safe interpolation into HTML templates.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return ch;
    }
  });
}

/**
 * Validate a URL and allow only http: or https: schemes (and optionally relative paths).
 * Rejects javascript:, data:, vbscript:, etc.
 */
export function sanitizeHttpUrl(
  raw: unknown,
  options: { allowRelative?: boolean } = {}
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Reject control characters and whitespace tricks like "java\tscript:"
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;

  if (options.allowRelative && trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Constant-time string comparison to avoid timing leaks on secrets/signatures.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Derive the HMAC secret used to sign arcade session cookies.
 * Prefers ARCADE_SESSION_SECRET; falls back to a domain-separated hash of an existing
 * server-only secret so production deploys keep working until the dedicated env var is set.
 */
function getArcadeSessionSecret(): string {
  const explicit =
    (import.meta.env?.ARCADE_SESSION_SECRET as string | undefined) ||
    process.env.ARCADE_SESSION_SECRET;
  if (explicit && explicit.length >= 16) {
    return explicit;
  }

  const fallbackSeed =
    (import.meta.env?.UPSTASH_REDIS_REST_TOKEN as string | undefined) ||
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    (import.meta.env?.SUPABASE_ANON_KEY as string | undefined) ||
    process.env.SUPABASE_ANON_KEY ||
    'dev-only-insecure-arcade-secret';

  return crypto
    .createHash('sha256')
    .update(`chimera-arcade-session-v1:${fallbackSeed}`)
    .digest('hex');
}

function signSessionId(sid: string): string {
  return crypto
    .createHmac('sha256', getArcadeSessionSecret())
    .update(sid)
    .digest('base64url');
}

/**
 * Mint a new cryptographically random arcade session ID and signed cookie token.
 */
export function createArcadeSession(): { sid: string; token: string } {
  const sid = crypto.randomBytes(16).toString('hex');
  const sig = signSessionId(sid);
  return { sid, token: `${sid}.${sig}` };
}

/**
 * Verify a signed arcade session token and return the verified session ID, or null.
 */
export function verifyArcadeSessionToken(token: string | null | undefined): string | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [sid, sig] = parts;
  if (!/^[0-9a-f]{32}$/.test(sid) || !sig) return null;

  const expected = signSessionId(sid);
  if (!timingSafeEqualStr(sig, expected)) return null;
  return sid;
}

/**
 * Parse a specific cookie value from a Request's Cookie header.
 */
export function getCookieValue(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;

  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(eqIdx + 1).trim());
    }
  }
  return null;
}

/**
 * Extract and verify the arcade session ID from the HttpOnly session cookie.
 */
export function getVerifiedArcadeSessionId(request: Request): string | null {
  const token = getCookieValue(request, ARCADE_SESSION_COOKIE);
  return verifyArcadeSessionToken(token);
}

/**
 * Build the Set-Cookie header for an arcade session token.
 */
export function buildArcadeSessionCookie(token: string, request: Request): string {
  const isHttps =
    request.url.startsWith('https://') ||
    request.headers.get('x-forwarded-proto') === 'https' ||
    process.env.NODE_ENV === 'production';

  const parts = [
    `${ARCADE_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
  ];

  if (isHttps) {
    parts.push('Secure');
  }

  return parts.join('; ');
}
