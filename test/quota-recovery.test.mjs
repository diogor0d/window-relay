import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { notifyQuotaRecovered, quotaAvailability, readRecoveryNotifier } from "../src/quota-recovery.mjs";

const now = Date.parse("2026-12-04T12:00:00Z");
const quotaWindow = (usedPercent, windowDurationMins) => ({
  usedPercent, windowDurationMins, resetsAt: now / 1000 + windowDurationMins * 60 - 600
});

test("quota recovery requires current readings and clears all observed subscription limits", () => {
  const primary = quotaWindow(100, 300);
  const weekly = quotaWindow(100, 10080);
  const blocked = quotaAvailability("claude", { rateLimits: { primary, secondary: weekly } }, null, false, now);
  assert.deepEqual(blocked, { state: "blocked", durations: [300, 10080], requiresOrdinaryAllowed: false });
  const weeklyAvailable = { ...weekly, usedPercent: 70 };
  for (const [windows, inactive] of [
    [{ primary: { ...primary, usedPercent: 25 }, secondary: weekly }, false],
    [{ primary, secondary: weeklyAvailable }, false],
    [{ primary: null, secondary: weeklyAvailable }, false],
    [{ primary: { ...primary, usedPercent: 5, resetsAt: now / 1000 }, secondary: weeklyAvailable }, false],
    [{ primary: { ...primary, usedPercent: null }, secondary: weeklyAvailable }, false],
    [{ primary: { ...primary, usedPercent: 8 }, secondary: null }, false]
  ]) {
    assert.notEqual(quotaAvailability("claude", { rateLimits: windows }, blocked, inactive, now).state, "available");
  }
  assert.equal(quotaAvailability("claude", { rateLimits: { primary: null, secondary: weeklyAvailable } }, blocked, true, now).state, "available");
  const weeklyOnly = quotaAvailability("claude", { rateLimits: { primary: null, secondary: weekly } }, null, false, now);
  assert.equal(quotaAvailability("claude", { rateLimits: { primary: null, secondary: weeklyAvailable } }, weeklyOnly, false, now).state, "available");

  const healthy = { rateLimits: { primary: { ...primary, usedPercent: 20 }, secondary: weeklyAvailable } };
  const reserve = quotaAvailability("codex", { ...healthy, ordinaryUsageAllowed: false }, null, false, now);
  assert.equal(reserve.state, "blocked");
  assert.equal(quotaAvailability("codex", healthy, reserve, false, now).state, "unknown");
  assert.equal(quotaAvailability("codex", { ...healthy, ordinaryUsageAllowed: true }, reserve, false, now).state, "available");
  assert.equal(quotaAvailability("codex", { rateLimits: { ...healthy.rateLimits, rateLimitReachedType: "primary" } }, null, false, now).state, "blocked");
});

test("accepts only a configured Home Assistant origin and a Companion notification action", () => {
  const env = { WINDOWRELAY_HA_URL: "https://ha.example.invalid/", WINDOWRELAY_HA_TOKEN: "fixture-token",
    WINDOWRELAY_HA_NOTIFY_SERVICE: "mobile_app_fixture" };
  assert.equal(readRecoveryNotifier({}), null);
  assert.equal(readRecoveryNotifier(env).url.href, "https://ha.example.invalid/api/services/notify/mobile_app_fixture");
  for (const patch of [
    { WINDOWRELAY_HA_TOKEN: "" },
    { WINDOWRELAY_HA_URL: "https://hidden-secret@ha.example.invalid/" },
    { WINDOWRELAY_HA_URL: "https://ha.example.invalid/api/" },
    { WINDOWRELAY_HA_NOTIFY_SERVICE: "../shell_command/restart" }
  ]) assert.throws(() => readRecoveryNotifier({ ...env, ...patch }), error => !error.message.includes("hidden-secret"));
});

async function until(read, predicate = Boolean) {
  const end = Date.now() + 8_000;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await delay(25);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for the quota recovery fixture");
}

async function listen(server, ...address) {
  server.listen(...address);
  await once(server, "listening");
}

async function close(server) {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test("Home Assistant redirects and HTML success pages do not count as accepted alerts", async t => {
  const paths = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    req.resume();
    if (paths.length === 1) {
      res.writeHead(302, { location: "/access-login" });
      res.end();
    } else {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>Sign in</p>");
    }
  });
  await listen(server, 0, "127.0.0.1");
  t.after(() => close(server));
  const config = readRecoveryNotifier({ WINDOWRELAY_HA_URL: `http://127.0.0.1:${server.address().port}`,
    WINDOWRELAY_HA_TOKEN: "fixture-token", WINDOWRELAY_HA_NOTIFY_SERVICE: "mobile_app_fixture" });
  const account = { id: "fixture", label: "Fixture", provider: "codex" };
  assert.deepEqual(await notifyQuotaRecovered(config, account), { status: "rejected", httpStatus: 302, retryAt: null });
  assert.deepEqual(await notifyQuotaRecovered(config, account), { status: "rejected", httpStatus: 200 });
  assert.deepEqual(paths, ["/api/services/notify/mobile_app_fixture", "/api/services/notify/mobile_app_fixture"]);
});

test("full Codex and Claude reads queue separate Home Assistant alerts and recheck a retry after restart", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "wrq-"));
  const data = path.join(dir, "data"), home = path.join(dir, "codex"), bin = path.join(dir, "bin");
  const storePath = path.join(data, "store.json"), controlsPath = path.join(dir, "controls.json");
  const socket = path.join(dir, "claude.sock"), claudeID = "acct_000000000001";
  const codexID = "codex fixture";
  await Promise.all([data, home, bin].map(directory => mkdir(directory)));
  const calls = [];
  const controls = {
    now, httpStatus: 200, codex: { primary: quotaWindow(25, 300), secondary: quotaWindow(35, 10080) },
    claude: { primary: quotaWindow(20, 300), secondary: quotaWindow(40, 10080) }
  };
  async function update(patch = {}) {
    Object.assign(controls, patch);
    await writeFile(`${controlsPath}.tmp`, JSON.stringify(controls));
    await rename(`${controlsPath}.tmp`, controlsPath);
  }
  await update();
  const stored = async () => JSON.parse(await readFile(storePath, "utf8"));
  const recovery = async id => (await stored()).accounts.find(account => account.id === id)?.quotaRecovery;
  await writeFile(storePath, JSON.stringify({
    settings: { schedulerEnabled: false }, selectedAccountId: codexID,
    accounts: [
      { id: codexID, label: "Codex lab", provider: "codex", enabled: true, codeHome: home, threadState: { threadId: "fixture-thread" } },
      { id: claudeID, label: "Claude lab", provider: "claude", enabled: true }
    ]
  }));

  // Keep the entire fixture on this machine and move the retry clock without waiting a minute.
  const preload = path.join(dir, "fixture.mjs");
  await writeFile(preload, `
import { readFileSync } from "node:fs";
import { Server } from "node:net";
const clock = () => JSON.parse(readFileSync(process.env.QUOTA_FIXTURE_CONTROLS, "utf8")).now;
const FixtureDate = Date;
globalThis.Date = class extends FixtureDate {
  constructor(...args) { super(...(args.length ? args : [clock()])); }
  static now() { return clock(); }
};
const interval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 60_000 ? 50 : ms, ...args);
const listen = Server.prototype.listen;
Server.prototype.listen = function(port, host, ...args) {
  return listen.call(this, port, host === "0.0.0.0" ? "127.0.0.1" : host, ...args);
};
`);
  await writeFile(path.join(bin, "codex"), `#!/usr/bin/env node
if (process.env.WINDOWRELAY_HA_TOKEN || process.argv[2] === "logout") process.exit(91);
if (process.argv[2] === "login") { console.log("Logged in using ChatGPT"); process.exit(0); }
if (process.argv[2] !== "app-server") process.exit(1);
const { readFileSync } = require("node:fs");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const fixture = JSON.parse(readFileSync(process.env.QUOTA_FIXTURE_CONTROLS, "utf8"));
  if (request.method === "turn/start") process.exit(92);
  if (request.method === "account/rateLimits/read" && fixture.codexFailed) {
    console.log(JSON.stringify({ id: request.id, error: { code: -32000, message: "Fixture quota read unavailable" } }));
    return;
  }
  let result = {};
  if (request.method === "thread/resume") result = { thread: { id: "fixture-thread" } };
  if (request.method === "account/rateLimits/read") result = { rateLimits: fixture.codex };
  console.log(JSON.stringify({ id: request.id, result }));
});
`, { mode: 0o700 });

  const ha = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const id = new URL(body.data.url).searchParams.get("account");
    calls.push({ method: req.method, route: req.url, authorization: req.headers.authorization, body,
      queuedAt: (await recovery(id))?.recoveredAt, status: controls.httpStatus });
    res.writeHead(controls.httpStatus, { "content-type": "application/json" });
    res.end("[]");
  });
  const worker = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    if (req.url === `/usage/${claudeID}`) res.end(JSON.stringify({ identity: "a".repeat(64), rateLimits: controls.claude }));
    else if (req.url === `/status/${claudeID}`) res.end(JSON.stringify({ status: "ready" }));
    else if (req.url === "/health") res.end(JSON.stringify({ enabled: true, version: "fixture" }));
    else { res.statusCode = 404; res.end("{}"); }
  });
  let app;
  async function stop() {
    if (!app || app.exitCode !== null || app.signalCode !== null) return;
    app.kill("SIGTERM");
    const timer = setTimeout(() => app.kill("SIGKILL"), 3000);
    try { await once(app, "exit"); } finally { clearTimeout(timer); }
  }
  t.after(async () => {
    await stop();
    await Promise.all([ha, worker].filter(server => server.listening).map(close));
    await rm(dir, { recursive: true, force: true });
  });
  await Promise.all([listen(ha, 0, "127.0.0.1"), listen(worker, socket)]);
  const reservePort = createServer();
  await listen(reservePort, 0, "127.0.0.1");
  const port = reservePort.address().port;
  await close(reservePort);
  const origin = `http://127.0.0.1:${port}`;
  const request = async (route, method = "GET") => (await fetch(origin + route, { method })).json();
  const refresh = () => request("/api/refresh", "POST");
  async function start() {
    app = spawn(process.execPath, ["--import", preload, "src/server.mjs"], {
      cwd: new URL("../", import.meta.url),
      env: {
        PATH: `${bin}:${process.env.PATH}`, PORT: String(port), DATA_DIR: data, CODEX_HOME: home,
        WORKSPACE_DIR: dir, QUOTA_FIXTURE_CONTROLS: controlsPath, CLAUDE_WORKER_SOCKET: socket,
        CLAUDE_QUOTA_VERIFIED_VERSION: "fixture", STORE_SAVE_DELAY_MS: "25",
        WINDOWRELAY_HA_URL: `http://127.0.0.1:${ha.address().port}`, WINDOWRELAY_HA_TOKEN: "fixture-private-token",
        WINDOWRELAY_HA_NOTIFY_SERVICE: "mobile_app_quota_fixture"
      }, stdio: "ignore"
    });
    await until(() => request("/api/health").catch(() => null));
    await refresh();
  }

  await start();
  assert.equal(calls.length, 0, "initial free quota is a baseline");
  await update({ codex: { primary: quotaWindow(100, 300), secondary: quotaWindow(100, 10080) },
    claude: { primary: quotaWindow(100, 300), secondary: quotaWindow(100, 10080) } });
  await refresh();
  for (const id of [codexID, claudeID]) await until(() => recovery(id), state => state?.durations.length === 2);
  await update({ codex: { primary: quotaWindow(25, 300), secondary: quotaWindow(100, 10080) },
    claude: { primary: null, secondary: quotaWindow(40, 10080) } });
  await refresh();
  assert.equal(calls.length, 0, "weekly exhaustion or a missing session cannot establish recovery");

  await update({ claude: { ...controls.claude, sessionInactive: true } });
  await refresh();
  await until(() => calls.length, count => count === 1);
  await until(() => recovery(claudeID), state => state === null);
  assert.deepEqual(calls[0], {
    method: "POST", route: "/api/services/notify/mobile_app_quota_fixture", authorization: "Bearer fixture-private-token",
    body: {
      title: "Quota available again · Claude lab", message: "WindowRelay confirmed included Claude quota is available again.",
      data: { tag: `windowrelay-quota-${claudeID}`, url: `nest://relay?account=${claudeID}` }
    }, queuedAt: now, status: 200
  });

  await update({ httpStatus: 503, codex: { primary: quotaWindow(25, 300), secondary: quotaWindow(60, 10080) } });
  await refresh();
  await until(() => recovery(codexID), state => state?.retryAt > now);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].queuedAt, now);
  assert.equal(calls[1].body.data.url, "nest://relay?account=codex%20fixture");

  await stop();
  await update({ now: now + 61_000, httpStatus: 200, codexFailed: true });
  await start();
  assert.equal(calls.length, 2, "a restored alert waits for a successful read in this process");
  await update({ codexFailed: false });
  await refresh();
  await until(() => recovery(codexID), state => state === null);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.data.tag, calls[1].body.data.tag);
  assert.notEqual(calls[2].body.data.tag, calls[0].body.data.tag);
  await refresh();
  assert.equal(calls.length, 3, "repeated complete readings do not send another alert");

  const availableCodex = controls.codex;
  const blockedCodex = { ...availableCodex, secondary: quotaWindow(100, 10080) };
  await update({ codex: blockedCodex });
  await refresh();
  await update({ codex: availableCodex, httpStatus: 503 });
  await refresh();
  await until(() => recovery(codexID), state => state?.retryAt > controls.now);
  assert.equal(calls.length, 4, "a later blocked episode can generate a new alert");
  await update({ codex: blockedCodex, httpStatus: 200 });
  await refresh();
  await until(() => recovery(codexID), state => state?.recoveredAt === null);
  await update({ now: now + 122_000 });
  await refresh();
  assert.equal(calls.length, 4, "an account that blocks again does not retry the old alert");

  assert.equal(JSON.stringify(await request("/api/status")).includes("quotaRecovery"), false);
  assert.equal(JSON.stringify(await stored()).includes("fixture-private-token"), false);
});
