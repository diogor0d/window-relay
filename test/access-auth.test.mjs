import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAccessGate, readAccessConfig } from "../src/access-auth.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ISSUER = "https://team.cloudflareaccess.com";
const AUD = "a".repeat(64);
const SERVICE = "e367826f93b8d71185e03fe518aff3b4.access";
const NOW = 1_800_000_000_000;

function keyPair(kid) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } };
}

const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

function token(key, claims = {}, header = {}) {
  const body = `${part({ alg: "RS256", kid: key.kid, typ: "JWT", ...header })}.${part({
    type: "app", aud: [AUD], iss: ISSUER, iat: NOW / 1000 - 10, exp: NOW / 1000 + 60, ...claims
  })}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), key.privateKey).toString("base64url")}`;
}

const userClaims = { email: "Admin@Example.com", sub: "7335d417-61da-459d-899c-0a01c76a2f94", nbf: NOW / 1000 - 10 };
const serviceClaims = { common_name: SERVICE, sub: "" };
const signingKey = keyPair("key-1");

function gate(env = {}, { keys = [signingKey.jwk], clock = { now: NOW } } = {}) {
  const calls = { count: 0 };
  const allow = createAccessGate(readAccessConfig({
    ACCESS_TEAM_DOMAIN: ISSUER, ACCESS_AUD: AUD, ADMIN_EMAILS: "admin@example.com", ACCESS_SERVICE_TOKENS: SERVICE, ...env
  }), {
    now: () => clock.now,
    fetchKeys: async (issuer) => {
      assert.equal(issuer, ISSUER);
      calls.count += 1;
      if (keys instanceof Error) throw keys;
      return typeof keys === "function" ? keys() : keys;
    }
  });
  return { allow: (jwt, headers = {}) => allow({ ...headers, ...(jwt === undefined ? {} : { "cf-access-jwt-assertion": jwt }) }), calls, clock };
}

test("configuration is all or nothing", () => {
  assert.deepEqual(readAccessConfig({}), { emails: [], serviceTokens: [], issuer: "", audience: "" });
  assert.equal(readAccessConfig({ ACCESS_TEAM_DOMAIN: `${ISSUER}/`, ACCESS_AUD: AUD }).issuer, ISSUER);
  assert.throws(() => readAccessConfig({ ACCESS_TEAM_DOMAIN: ISSUER }), /both/);
  assert.throws(() => readAccessConfig({ ACCESS_AUD: AUD }), /both/);
  assert.throws(() => readAccessConfig({ ACCESS_SERVICE_TOKENS: SERVICE }), /ACCESS_TEAM_DOMAIN/);
  for (const domain of ["http://team.cloudflareaccess.com", "team.cloudflareaccess.com", `${ISSUER}/path`, "https://user@team.cloudflareaccess.com"]) {
    assert.throws(() => readAccessConfig({ ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: AUD }), /ACCESS_TEAM_DOMAIN/, domain);
  }
});

test("without verifier settings the e-mail header check is unchanged", async () => {
  const open = createAccessGate(readAccessConfig({}));
  assert.equal(await open({}), true);
  const listed = createAccessGate(readAccessConfig({ ADMIN_EMAILS: "admin@example.com, other@example.com" }));
  assert.equal(await listed({ "cf-access-authenticated-user-email": "Admin@Example.com" }), true);
  assert.equal(await listed({ "x-authenticated-user-email": "other@example.com" }), true);
  assert.equal(await listed({ "cf-access-authenticated-user-email": "someone@example.com" }), false);
  assert.equal(await listed({}), false);
});

test("a verified user or listed service token is allowed", async () => {
  const { allow, calls } = gate();
  assert.equal(await allow(token(signingKey, userClaims)), true);
  assert.equal(await allow(token(signingKey, serviceClaims)), true);
  assert.equal(await allow(token(signingKey, { ...userClaims, aud: AUD })), true, "a single audience string is accepted");
  assert.equal(calls.count, 1, "signing keys are fetched once and cached");
});

test("identity rules: unlisted users and service tokens are refused", async () => {
  const { allow } = gate();
  assert.equal(await allow(token(signingKey, { ...userClaims, email: "someone@example.com" })), false);
  assert.equal(await allow(token(signingKey, { common_name: "other.access", sub: "" })), false);
  assert.equal(await allow(token(signingKey, { sub: "" })), false, "a token naming nobody is refused");

  const anyUser = gate({ ADMIN_EMAILS: "" }).allow;
  assert.equal(await anyUser(token(signingKey, { ...userClaims, email: "someone@example.com" })), true);
  const noServices = gate({ ACCESS_SERVICE_TOKENS: "", ADMIN_EMAILS: "" }).allow;
  assert.equal(await noServices(token(signingKey, serviceClaims)), false, "service tokens are never allowed implicitly");
});

test("the e-mail header alone no longer authenticates", async () => {
  const { allow, calls } = gate();
  const spoofed = { "cf-access-authenticated-user-email": "admin@example.com" };
  assert.equal(await allow(undefined, spoofed), false);
  assert.equal(await allow("", spoofed), false);
  assert.equal(await allow("not-a-token", spoofed), false);
  assert.equal(await allow("a.b.c", spoofed), false);
  assert.equal(calls.count, 0, "malformed tokens never reach the key fetch");
});

test("wrong audience, issuer or validity window is refused", async () => {
  const { allow } = gate();
  assert.equal(await allow(token(signingKey, { ...userClaims, aud: ["b".repeat(64)] })), false);
  assert.equal(await allow(token(signingKey, { ...userClaims, aud: undefined })), false);
  assert.equal(await allow(token(signingKey, { ...userClaims, iss: "https://other.cloudflareaccess.com" })), false);
  assert.equal(await allow(token(signingKey, { ...userClaims, exp: NOW / 1000 - 1 })), false);
  assert.equal(await allow(token(signingKey, { ...userClaims, exp: undefined })), false);
  assert.equal(await allow(token(signingKey, { ...userClaims, exp: String(NOW / 1000 + 60) })), false);
  assert.equal(await allow(token(signingKey, { ...userClaims, nbf: NOW / 1000 + 600 })), false);
});

test("forged signatures are refused", async () => {
  const { allow } = gate();
  const good = token(signingKey, { ...userClaims, email: "someone@example.com" });
  const [head, , signature] = good.split(".");
  const swapped = `${head}.${part({ type: "app", aud: [AUD], iss: ISSUER, exp: NOW / 1000 + 60, ...userClaims })}.${signature}`;
  assert.equal(await allow(swapped), false, "payload replaced under an existing signature");

  const impostor = keyPair("key-1");
  assert.equal(await allow(token(impostor, userClaims)), false, "another key reusing the key ID");

  const unsigned = `${part({ alg: "none", kid: "key-1" })}.${part({ aud: [AUD], iss: ISSUER, exp: NOW / 1000 + 60, ...userClaims })}.`;
  assert.equal(await allow(unsigned), false, "alg none");

  const body = `${part({ alg: "HS256", kid: "key-1" })}.${part({ aud: [AUD], iss: ISSUER, exp: NOW / 1000 + 60, ...userClaims })}`;
  const hmac = createHmac("sha256", JSON.stringify(signingKey.jwk)).update(body).digest("base64url");
  assert.equal(await allow(`${body}.${hmac}`), false, "HMAC keyed with the public key");
  assert.equal(await allow(token(signingKey, userClaims, { alg: "RS512" })), false);
});

test("key rotation is picked up, and unknown key IDs cannot force a fetch per request", async () => {
  let published = [signingKey.jwk];
  const { allow, calls, clock } = gate({}, { keys: () => published });
  assert.equal(await allow(token(signingKey, userClaims)), true);

  const rotated = keyPair("key-2");
  published = [signingKey.jwk, rotated.jwk];
  assert.equal(await allow(token(rotated, userClaims)), false, "inside the refresh interval the new key is still unknown");
  assert.equal(await allow(token(keyPair("key-3"), userClaims)), false);
  assert.equal(calls.count, 1);

  clock.now += 61_000;
  assert.equal(await allow(token(rotated, { ...userClaims, exp: clock.now / 1000 + 60 })), true);
  assert.equal(calls.count, 2);
});

test("a failed or empty key fetch refuses the request and is retried later", async () => {
  for (const keys of [new Error("offline"), [], [{ kty: "EC", kid: "key-1" }], { keys: "nope" }]) {
    const { allow } = gate({}, { keys });
    assert.equal(await allow(token(signingKey, userClaims)), false);
  }
  let published = new Error("offline");
  const { allow, clock } = gate({}, { keys: () => { if (published instanceof Error) throw published; return published; } });
  assert.equal(await allow(token(signingKey, userClaims)), false);
  published = [signingKey.jwk];
  clock.now += 61_000;
  assert.equal(await allow(token(signingKey, { ...userClaims, exp: clock.now / 1000 + 60 })), true);
});

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function spawnServer(t, env) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "access-auth-"));
  const binDir = path.join(temp, "bin");
  const dataDir = path.join(temp, "data");
  await Promise.all([mkdir(binDir), mkdir(dataDir)]);
  await writeFile(path.join(binDir, "codex"), "#!/bin/sh\necho 'Not logged in'\nexit 1\n");
  await chmod(path.join(binDir, "codex"), 0o755);
  const port = await freePort();
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env, PATH: `${binDir}:${process.env.PATH}`, PORT: String(port), DATA_DIR: dataDir,
      CODEX_HOME: path.join(temp, "codex-home"), CODEX_ACCOUNTS_DIR: path.join(temp, "accounts"), WORKSPACE_DIR: temp,
      ADMIN_EMAILS: "", ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ACCESS_SERVICE_TOKENS: "",
      TELEGRAM_BOT_TOKEN: "", TELEGRAM_CHAT_ID: "", CLAUDE_WORKER_SOCKET: "", CLAUDE_QUOTA_VERIFIED_VERSION: "",
      ...env
    },
    stdio: ["ignore", "ignore", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise(resolve => child.exitCode === null ? child.once("close", resolve) : resolve());
    await rm(temp, { recursive: true, force: true });
  });
  return { child, base: `http://127.0.0.1:${port}`, stderr: () => stderr };
}

test("the server refuses to start with half of the verifier settings", { timeout: 30000 }, async (t) => {
  const { child, stderr } = await spawnServer(t, { ACCESS_AUD: AUD });
  const code = await new Promise(resolve => child.once("close", resolve));
  assert.notEqual(code, 0);
  assert.match(stderr(), /ACCESS_TEAM_DOMAIN and ACCESS_AUD/);
});

test("with the verifier on, the API needs a token and health stays open", { timeout: 30000 }, async (t) => {
  const { child, base, stderr } = await spawnServer(t, { ACCESS_TEAM_DOMAIN: ISSUER, ACCESS_AUD: AUD, ADMIN_EMAILS: "admin@example.com" });
  const deadline = Date.now() + 15000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${stderr().slice(-500)}`);
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error("server did not become ready");
    await delay(100);
  }
  const spoofed = { "cf-access-authenticated-user-email": "admin@example.com" };
  assert.equal((await fetch(`${base}/api/status`, { headers: spoofed })).status, 403);
  assert.equal((await fetch(`${base}/api/status`, { headers: { ...spoofed, "cf-access-jwt-assertion": "a.b.c" } })).status, 403);
  assert.equal((await fetch(`${base}/api/run-now`, { method: "POST", headers: spoofed })).status, 403);
});
