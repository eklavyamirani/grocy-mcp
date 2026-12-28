// Who may call the connector, with the checks canvas's, violin's and workout's
// connectors make (app-platform records 0193, 0214):
// 1. a bearer token signed by the platform's Pocket ID (its JWKS), with
//    iss = OIDC_ISSUER, aud = this app's MCP resource, unexpired;
// 2. Pocket ID's userinfo for the token (cached five minutes) names the same
//    subject and one of MCP_ALLOWED_GROUPS. Access tokens carry no groups.
// The answer is the caller's email: it is the Grocy username, the same one the
// platform sign-in gives Grocy for this person's browser.
// A refused token is an AuthError (401, sign in again). Pocket ID being
// unreachable is not: that is a 503, so Claude doesn't drop a good sign-in.
import { createHash } from 'node:crypto';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';

export const MCP_PATH = '/mcp';
export const METADATA_ROOT = '/.well-known/oauth-protected-resource';

export type Settings = { resource: string; metadataUrl: string; issuer: string; allowedGroups: string[] };

export function settingsFrom(env: NodeJS.ProcessEnv): Settings {
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const appUrl = required('APP_URL').replace(/\/+$/, '');
  const allowedGroups = required('MCP_ALLOWED_GROUPS').split(',').map((g) => g.trim()).filter(Boolean);
  if (!allowedGroups.length) throw new Error('MCP_ALLOWED_GROUPS names no group');
  return { resource: appUrl + MCP_PATH, metadataUrl: appUrl + METADATA_ROOT + MCP_PATH, issuer: required('OIDC_ISSUER'), allowedGroups };
}

export class AuthError extends Error {}

type UserInfo = { sub: string; email: string | null; groups: string[] };
const CACHE_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10_000;
// It becomes a header value that Grocy trusts, so nothing unusual gets through.
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

export class AccessCheck {
  private settings: Settings;
  private idp: { jwks: JWTVerifyGetKey; userinfo: string } | null = null;
  private cache = new Map<string, { until: number; info: UserInfo }>();

  constructor(settings: Settings) {
    this.settings = settings;
  }

  private async discover() {
    if (!this.idp) {
      const response = await fetch(`${this.settings.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) throw new Error(`discovery: ${response.status}`);
      const d = (await response.json()) as { jwks_uri: string; userinfo_endpoint: string };
      this.idp = { jwks: createRemoteJWKSet(new URL(d.jwks_uri)), userinfo: d.userinfo_endpoint };
    }
    return this.idp;
  }

  /** The caller's email. */
  async verify(authorization: string | undefined): Promise<string> {
    const token = /^Bearer\s+([A-Za-z0-9_\-.]+)$/i.exec(authorization ?? '')?.[1];
    if (!token) throw new AuthError('no bearer token');
    const idp = await this.discover();
    let sub: string | undefined;
    try {
      const { payload } = await jwtVerify(token, idp.jwks, {
        issuer: this.settings.issuer,
        audience: this.settings.resource,
        algorithms: ['RS256', 'ES256', 'EdDSA', 'PS256'],
        requiredClaims: ['exp', 'sub'],
      });
      sub = payload.sub;
    } catch (error) {
      if (!(error instanceof errors.JOSEError) || error instanceof errors.JWKSTimeout) throw error;
      throw new AuthError(`token refused: ${error.code}`);
    }
    const info = await this.userinfo(token, idp.userinfo);
    if (!sub || info.sub !== sub) throw new AuthError('userinfo names another subject');
    if (!info.groups.some((g) => this.settings.allowedGroups.includes(g))) throw new AuthError('not in an allowed group');
    if (!info.email) throw new AuthError('no usable email');
    return info.email;
  }

  private async userinfo(token: string, endpoint: string): Promise<UserInfo> {
    const key = createHash('sha256').update(token).digest('hex');
    const hit = this.cache.get(key);
    if (hit && hit.until > Date.now()) return hit.info;
    const response = await fetch(endpoint, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.status >= 500) throw new Error(`userinfo: ${response.status}`);
    if (!response.ok) throw new AuthError(`userinfo: ${response.status}`);
    const body = (await response.json()) as { sub?: unknown; email?: unknown; groups?: unknown };
    const info = {
      sub: String(body.sub ?? ''),
      // email_verified is false for everyone who signed up: the platform sends no
      // verification mail, and its sign-in (oauth2-proxy) accepts that too. Emails
      // are unique in Pocket ID, and people can't change their own.
      email: typeof body.email === 'string' && EMAIL.test(body.email) ? body.email : null,
      groups: Array.isArray(body.groups) ? body.groups.filter((g) => typeof g === 'string') : [],
    };
    if (this.cache.size > 1000) this.cache.clear();
    this.cache.set(key, { until: Date.now() + CACHE_MS, info });
    return info;
  }
}
