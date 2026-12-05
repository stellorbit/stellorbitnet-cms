/**
 * Cloudflare Access の JWT 検証
 * Worker の手前で Access が認証していても、設定漏れ・別経路のアクセスに備えて
 * Worker 側でも署名・iss・aud・有効期限を確認する。
 */

const JWKS_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_SEC = 60;

let jwksCache = { domain: '', fetchedAt: 0, keys: new Map() };

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function decodeJson(segment) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(segment)));
}

// team domain は "example" または "example.cloudflareaccess.com" のどちらでも受け付ける
export function normalizeTeamDomain(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!raw) return '';
  const host = raw.endsWith('.cloudflareaccess.com') ? raw : `${raw}.cloudflareaccess.com`;
  return /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(host) ? host : '';
}

async function loadKeys(domain, forceRefresh) {
  const fresh = jwksCache.domain === domain && Date.now() - jwksCache.fetchedAt < JWKS_TTL_MS;
  if (fresh && !forceRefresh) return jwksCache.keys;

  const res = await fetch(`https://${domain}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
  const { keys } = await res.json();
  if (!Array.isArray(keys)) throw new Error('JWKS format is invalid');

  const map = new Map();
  for (const jwk of keys) {
    if (jwk.kty !== 'RSA' || !jwk.kid) continue;
    const key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    map.set(jwk.kid, key);
  }
  jwksCache = { domain, fetchedAt: Date.now(), keys: map };
  return map;
}

/**
 * @returns {Promise<{ok: true, payload: object} | {ok: false, status: number, reason: string}>}
 */
export async function verifyAccessJwt(request, env) {
  const domain = normalizeTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  const audience = String(env.CF_ACCESS_AUD || '').trim();
  if (!domain || !audience) {
    return { ok: false, status: 503, reason: 'access-not-configured' };
  }

  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) return { ok: false, status: 401, reason: 'missing-token' };

  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, status: 401, reason: 'malformed-token' };

  let header;
  let payload;
  try {
    header = decodeJson(parts[0]);
    payload = decodeJson(parts[1]);
  } catch {
    return { ok: false, status: 401, reason: 'malformed-token' };
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') {
    return { ok: false, status: 401, reason: 'unsupported-algorithm' };
  }

  let keys;
  try {
    keys = await loadKeys(domain, false);
    if (!keys.has(header.kid)) keys = await loadKeys(domain, true);
  } catch {
    return { ok: false, status: 503, reason: 'jwks-unavailable' };
  }
  const key = keys.get(header.kid);
  if (!key) return { ok: false, status: 401, reason: 'unknown-key' };

  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      base64UrlToBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, status: 401, reason: 'bad-signature' };

  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(audience)) return { ok: false, status: 403, reason: 'audience-mismatch' };
  if (payload.iss !== `https://${domain}`) return { ok: false, status: 403, reason: 'issuer-mismatch' };
  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SEC < now) {
    return { ok: false, status: 401, reason: 'expired' };
  }
  if (typeof payload.nbf === 'number' && payload.nbf - CLOCK_SKEW_SEC > now) {
    return { ok: false, status: 401, reason: 'not-yet-valid' };
  }

  return { ok: true, payload };
}
