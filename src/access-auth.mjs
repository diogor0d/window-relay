import { createPublicKey, verify } from "node:crypto";

const KEY_REFRESH_MS = 60_000;
const CLOCK_SKEW_SECONDS = 60;

function list(value) {
  return (value || "").split(",").map((item) => item.trim()).filter(Boolean);
}

// Reads the access settings once at startup. A half-configured verifier must stop the server, not open it.
export function readAccessConfig(env) {
  const emails = list(env.ADMIN_EMAILS).map((email) => email.toLowerCase());
  const serviceTokens = list(env.ACCESS_SERVICE_TOKENS);
  const domain = (env.ACCESS_TEAM_DOMAIN || "").trim();
  const audience = (env.ACCESS_AUD || "").trim();
  if (!domain && !audience) {
    if (serviceTokens.length) {
      throw new Error("ACCESS_SERVICE_TOKENS needs ACCESS_TEAM_DOMAIN and ACCESS_AUD: a service token is only identified by a verified Access JWT");
    }
    return { emails, serviceTokens, issuer: "", audience: "" };
  }
  if (!domain || !audience) {
    throw new Error("Set both ACCESS_TEAM_DOMAIN and ACCESS_AUD, or neither");
  }
  let url;
  try { url = new URL(domain); } catch { url = null; }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !["", "/"].includes(url.pathname)) {
    throw new Error("ACCESS_TEAM_DOMAIN must look like https://<team>.cloudflareaccess.com");
  }
  return { emails, serviceTokens, issuer: url.origin, audience };
}

function decodePart(part) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error("malformed token");
  return Buffer.from(part, "base64url");
}

function decodeJson(part) {
  const value = JSON.parse(decodePart(part).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("malformed token");
  return value;
}

export async function fetchAccessKeys(issuer) {
  const response = await fetch(`${issuer}/cdn-cgi/access/certs`, { redirect: "error", signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Access certs returned HTTP ${response.status}`);
  return (await response.json()).keys;
}

// Verifies Cloudflare Access application tokens (RS256) against the team's published signing keys.
export function createAccessVerifier({ issuer, audience, fetchKeys = fetchAccessKeys, now = Date.now }) {
  let keys = new Map();
  let fetchedAt = -Infinity;
  let pending = null;

  async function refresh() {
    pending ||= (async () => {
      try {
        const jwks = await fetchKeys(issuer);
        const next = new Map();
        for (const jwk of Array.isArray(jwks) ? jwks : []) {
          if (jwk?.kty !== "RSA" || typeof jwk.kid !== "string") continue;
          next.set(jwk.kid, createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" }));
        }
        if (next.size === 0) throw new Error("Access certs held no RSA keys");
        keys = next;
      } catch (error) {
        console.error("Cloudflare Access signing keys could not be loaded", error.message);
        throw error;
      } finally {
        fetchedAt = now();
        pending = null;
      }
    })();
    return pending;
  }

  async function keyFor(kid) {
    // An unknown key ID is how a rotation shows up, but it must not let a caller trigger a fetch per request.
    if (!keys.has(kid) && now() - fetchedAt >= KEY_REFRESH_MS) await refresh();
    const key = keys.get(kid);
    if (!key) throw new Error("unknown signing key");
    return key;
  }

  return async function verifyAccessToken(token) {
    if (typeof token !== "string") throw new Error("missing token");
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("malformed token");
    const header = decodeJson(parts[0]);
    // The algorithm is fixed here and never taken from the token beyond this equality check.
    if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("unsupported token");
    const key = await keyFor(header.kid);
    if (!verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, decodePart(parts[2]))) {
      throw new Error("bad signature");
    }
    const claims = decodeJson(parts[1]);
    const seconds = now() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== issuer) throw new Error("wrong issuer");
    if (!audiences.includes(audience)) throw new Error("wrong audience");
    if (typeof claims.exp !== "number" || claims.exp <= seconds) throw new Error("expired token");
    if (claims.nbf !== undefined && !(typeof claims.nbf === "number" && claims.nbf <= seconds + CLOCK_SKEW_SECONDS)) {
      throw new Error("token not yet valid");
    }
    return claims;
  };
}

// Returns an async (headers) => boolean deciding whether a request may use the API.
export function createAccessGate(config, options = {}) {
  const { emails, serviceTokens, issuer, audience } = config;
  if (!issuer) {
    // Without JWT verification the e-mail header is only as trustworthy as the network path to this port.
    return async (headers) => {
      if (emails.length === 0) return true;
      const email = String(headers["cf-access-authenticated-user-email"] || headers["x-authenticated-user-email"] || "")
        .trim().toLowerCase();
      return emails.includes(email);
    };
  }
  const verifyToken = createAccessVerifier({ issuer, audience, ...options });
  return async (headers) => {
    let claims;
    try {
      claims = await verifyToken(headers["cf-access-jwt-assertion"]);
    } catch {
      return false;
    }
    if (typeof claims.email === "string" && claims.email) {
      return emails.length === 0 || emails.includes(claims.email.trim().toLowerCase());
    }
    // A service token has no user: Access puts its Client ID in common_name. It must be listed explicitly.
    return typeof claims.common_name === "string" && serviceTokens.includes(claims.common_name);
  };
}
