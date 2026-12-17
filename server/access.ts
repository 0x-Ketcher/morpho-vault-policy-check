import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

// These are public identifiers. No Access signing secret belongs on the server.
export function accessPolicy(team: string | undefined, audience: string | undefined) {
  if (team === undefined && audience === undefined) return;
  if (!team || !/^[a-z0-9-]+$/.test(team) || !audience?.trim()) {
    throw new Error("Set both CF_ACCESS_TEAM and CF_ACCESS_AUD");
  }
  const issuer = `https://${team}.cloudflareaccess.com`;
  const keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
  return async function hasAccess(token: string | undefined, getKey: JWTVerifyGetKey = keys) {
    if (typeof token !== 'string') return false;
    try {
      const { payload } = await jwtVerify(token, getKey, {
        issuer,
        audience,
        algorithms: ['RS256'],
        requiredClaims: ['exp'],
      });
      // The login redirect also carries signed metadata for this audience.
      return payload.type === 'app';
    } catch {
      return false;
    }
  };
}
