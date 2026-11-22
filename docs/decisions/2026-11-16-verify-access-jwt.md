# Verify the Cloudflare Access JWT and admit service tokens

Date: 2026-11-16. Status: implemented and unit-tested; not deployed.

## Context

The API trusted the `Cf-Access-Authenticated-User-Email` header and compared it with `ADMIN_EMAILS`. That header is plain text: anything that reaches the port without passing through Access can set it. The Nest iOS app is to become an API client and authenticates with an Access service token, which has no e-mail at all, so the header check can only refuse it or (with `ADMIN_EMAILS` unset) admit everyone.

## Decision

- `src/access-auth.mjs` verifies the `Cf-Access-Jwt-Assertion` token when `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are both set: RS256 signature against the team's published keys, issuer, audience, expiry and not-before. Only RS256 is accepted, whatever the token header says.
- With verification on, a user is identified by the token's `email` claim (allowed if `ADMIN_EMAILS` is empty or lists it) and a service token by its `common_name` claim, which is its Client ID (allowed only if listed in `ACCESS_SERVICE_TOKENS`). The e-mail header is ignored.
- With both settings unset, behaviour is exactly as before. One without the other, or `ACCESS_SERVICE_TOKENS` without verification, stops the server at startup.
- Signing keys are cached. An unknown key ID triggers a refetch at most once a minute, which follows Cloudflare's key rotation without letting a caller cause a fetch per request. A failed fetch refuses the request.
- Implemented with `node:crypto`; no new dependency.

## Consequences

- With verification on, the server needs outbound HTTPS to the team domain. If the keys cannot be fetched after a restart, every API request is refused until they can.
- A listed service token has the full API, including account sign-in and removal. There are no per-client scopes; add them before giving a token to anything less trusted than the owner's own phone.
- Static files are still served without a check; they hold no account data.
- Tests sign tokens with a local key. Nothing here has been checked against a token issued by Cloudflare.
