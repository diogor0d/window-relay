import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

async function until(read, check = Boolean) {
  const deadline = Date.now() + 12_000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error(`Fixture did not reach the expected state: ${JSON.stringify(value).slice(0, 400)}`);
}

test("Antigravity accounts support Google OAuth login, model catalog, quota pools, alerts, and 5-hour scheduled windows", async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), "cwr-agy-"));
  const data = path.join(temp, "data");
  const homes = path.join(temp, "antigravity-accounts");
  const bin = path.join(temp, "bin");
  const storePath = path.join(data, "store.json");
  const messages = path.join(temp, "messages");
  const preload = path.join(temp, "preload.mjs");
  const codexHome = path.join(temp, "home-codex");
  const agyBinary = path.join(bin, "agy");
  await Promise.all([data, homes, bin, codexHome].map((dir) => mkdir(dir)));
  await Promise.all([
    writeFile(path.join(bin, "codex"),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(path.join(repo, "test", "browser", "fake-codex.cjs"))} "$@"\n`, { mode: 0o700 }),
    writeFile(agyBinary,
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(path.join(repo, "test", "browser", "fake-agy.cjs"))} "$@"\n`, { mode: 0o700 })
  ]);

  // Pin clock to 06:00 Europe/Lisbon (UTC in winter, 2026-12-13T06:00:00Z) to verify the 06:00/11:00/16:00/21:00 window schedule.
  const now = Date.parse("2026-12-13T06:00:00Z");
  await writeFile(messages, "");
  await writeFile(preload, `
import { appendFileSync } from "node:fs";
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [${now}])); }
  static now() { return ${now}; }
};
const every = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => every(fn, ms === 10_000 ? 100 : ms, ...args);
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith("https://api.telegram.org/botfixture-token/")) throw new Error("Unexpected fetch");
  appendFileSync(${JSON.stringify(messages)}, JSON.stringify(JSON.parse(options.body).text) + "\\n");
  return Response.json({ ok: true });
};
`);

  const reserve = createServer();
  await new Promise((resolve, reject) => reserve.listen(0, "127.0.0.1", resolve).once("error", reject));
  const { port } = reserve.address();
  await new Promise((resolve) => reserve.close(resolve));

  let app;
  async function stop(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 2000);
    await new Promise((resolve) => child.once("exit", resolve));
    clearTimeout(deadline);
  }
  t.after(async () => {
    await stop(app);
    await rm(temp, { recursive: true, force: true });
  });

  const request = async (route, method = "GET", body) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };

  const startApp = async (binaryPath) => {
    app = spawn(process.execPath, ["--import", preload, "src/server.mjs"], {
      cwd: repo,
      env: {
        ...process.env,
        DATA_DIR: data,
        CODEX_HOME: codexHome,
        CODEX_ACCOUNTS_DIR: path.join(temp, "codex-accounts"),
        ANTIGRAVITY_ACCOUNTS_DIR: homes,
        ANTIGRAVITY_BINARY: binaryPath,
        WORKSPACE_DIR: temp,
        PATH: `${bin}:${process.env.PATH}`,
        PORT: String(port),
        ADMIN_EMAILS: "",
        TELEGRAM_BOT_TOKEN: "fixture-token",
        TELEGRAM_CHAT_ID: "fixture-chat",
        GEMINI_API_KEY: "fixture-not-inherited",
        WINDOWRELAY_HA_TOKEN: "",
        STORE_SAVE_DELAY_MS: "100"
      },
      stdio: ["ignore", "ignore", "pipe"]
    });
    app.stderr.on("data", (chunk) => t.diagnostic(chunk.toString().slice(0, 500)));
    await until(() => request("/api/health").catch(() => null));
  };

  // 1. Fresh store defaults to 06:00, 11:00, 16:00, 21:00 and gracefully handles missing agy binary.
  await startApp(path.join(bin, "missing-agy"));
  const initialSettings = (await request("/api/settings")).body;
  assert.deepEqual(initialSettings.scheduleTimes, ["06:00", "11:00", "16:00", "21:00"]);
  assert.equal((await request("/api/status")).body.antigravityAvailable, false);
  assert.equal((await request("/api/accounts", "POST", { provider: "antigravity", label: "Agy" })).status, 503);
  await stop(app);

  // Configure alerts and pause scheduler for setup.
  const seeded = JSON.parse(await readFile(storePath, "utf8"));
  seeded.settings.schedulerEnabled = false;
  seeded.settings.telegramAlertsEnabled = true;
  seeded.settings.telegramQuotaWarningPercents = [80];
  seeded.accounts[0].enabled = false;
  await writeFile(storePath, JSON.stringify(seeded));

  // 2. Start with fake agy binary available.
  await startApp(agyBinary);
  assert.equal((await request("/api/status")).body.antigravityAvailable, true);

  const account = async (id) => (await request("/api/accounts")).body.accounts.find((item) => item.id === id);
  const logs = async (id) => (await readFile(path.join(homes, id, "fixture-log"), "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const quota = (id, payload) => writeFile(path.join(homes, id, "fixture-quota"), JSON.stringify({ now, ...payload }));
  const runs = async () => (await request("/api/activity")).body.runs;

  const agy = (await request("/api/accounts", "POST", { provider: "antigravity", label: "Antigravity Main", enabled: true })).body.account;
  assert.equal(agy.provider, "antigravity");
  assert.equal(agy.enabled, false, "new Antigravity accounts stay paused until explicitly enabled");
  assert.equal((await request(`/api/accounts/${agy.id}`, "PATCH", { settings: { workspaceDir: "/tmp" } })).status, 422);
  assert.equal((await request("/api/auth/device/start", "POST", { accountId: agy.id })).status, 422);
  assert.equal((await request("/api/thread/goal", "POST", { accountId: agy.id, objective: "test" })).status, 422);

  // 3. CSRF hardening + Google OAuth browser sign-in flow (callback URL paste).
  for (const headers of [
    { "Content-Type": "application/json", Origin: "https://evil.example" },
    { "Content-Type": "text/plain" },
    { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }
  ]) {
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/auth/antigravity/start`, {
      method: "POST", headers, body: JSON.stringify({ accountId: agy.id })
    })).status, 403);
  }
  assert.equal((await request("/api/auth/antigravity/start", "POST", { accountId: "default" })).status, 422);

  const login = (await request("/api/auth/antigravity/start", "POST", { accountId: agy.id })).body;
  assert.equal(login.status, "running");
  const authStep = (await until(() => request(`/api/auth/antigravity/current?accountId=${agy.id}`), (res) => res.body.phase === "authorize")).body;
  assert.equal(new URL(authStep.url).origin, "https://accounts.google.com");
  assert.equal(JSON.stringify(authStep).includes("PRIVATE_AGY_LOGIN_DIAGNOSTIC"), false);

  // Reject wrong state and newline injection.
  assert.equal((await request("/api/auth/antigravity/code", "POST", {
    accountId: agy.id, sessionId: login.id, code: "fixture-agy-code\n/usage"
  })).status, 422);
  assert.equal((await request("/api/auth/antigravity/code", "POST", {
    accountId: agy.id, sessionId: login.id, code: "https://antigravity.google/oauth-callback?code=fixture-agy-code&state=wrong"
  })).status, 422);

  const callbackUrl = "https://antigravity.google/oauth-callback?code=fixture-agy-code&state=fixture-state-1234567890";
  assert.equal((await request("/api/auth/antigravity/code", "POST", {
    accountId: agy.id, sessionId: login.id, code: callbackUrl
  })).status, 200);
  const completedLogin = (await until(() => request(`/api/auth/antigravity/current?accountId=${agy.id}`), (res) => res.body.status === "completed")).body;
  assert.equal(completedLogin.url, "");
  assert.equal(JSON.stringify(completedLogin).includes("SECRET_AGY_TOKEN"), false);
  assert.equal((await request(`/api/auth/status?accountId=${agy.id}`)).body.loggedIn, true);

  // Verify no OAuth secrets were persisted in store.json.
  await delay(200);
  const persistedAfterLogin = await readFile(storePath, "utf8");
  for (const secret of ["fixture-agy-code", "code_challenge", "PRIVATE_AGY_LOGIN_DIAGNOSTIC", "SECRET_AGY_TOKEN", "browser-agy@example.invalid"]) {
    assert.equal(persistedAfterLogin.includes(secret), false);
  }

  // 4. Models catalog & quota refresh.
  const modelsRes = (await request(`/api/models?accountId=${agy.id}`)).body;
  assert.equal(modelsRes.recommendedModel, "gemini-4-hydrogen-low");
  assert.ok(modelsRes.data.some((entry) => entry.model === "claude-sonnet-5-5-low"));

  await quota(agy.id, { gemini5h: 12, geminiWeekly: 25, thirdParty5h: null, thirdPartyWeekly: null });
  await request("/api/refresh", "POST");
  const live = await account(agy.id);
  assert.equal(live.quotaStatus.live, true);
  assert.equal(live.dashboard.rateLimits.planType, "Gemini Models");
  assert.equal(live.dashboard.rateLimits.primary.usedPercent, 12);
  assert.equal(live.dashboard.rateLimits.secondary.usedPercent, 25);

  const metricsRes = (await request("/api/usage-metrics?provider=antigravity")).body;
  assert.equal(metricsRes.accounts.length, 1);
  assert.equal(metricsRes.accounts[0].status, "unsupported");

  // Crossing 80% triggers Telegram quota warning.
  await quota(agy.id, { gemini5h: 85, geminiWeekly: 28, thirdParty5h: null, thirdPartyWeekly: null });
  await request("/api/refresh", "POST");
  await until(() => readFile(messages, "utf8"), (text) => text.includes("Antigravity Main"));

  // Switching model to Claude/GPT pool immediately projects 3p pool.
  assert.equal((await request(`/api/accounts/${agy.id}`, "PATCH", { settings: { model: "claude-sonnet-5-5-low" } })).status, 200);
  const switched = await account(agy.id);
  assert.equal(switched.dashboard.rateLimits.limitId, "3p");
  assert.equal(switched.dashboard.rateLimits.sessionInactive, true);

  // Switch back to automatic (cheapest Gemini model).
  assert.equal((await request(`/api/accounts/${agy.id}`, "PATCH", { settings: { model: null } })).status, 200);
  assert.equal((await account(agy.id)).dashboard.rateLimits.limitId, "gemini");

  // 5. Manual send, overlap skip, conversation resume, and secret isolation.
  const manual = (await request("/api/run-now", "POST", { accountId: agy.id, prompt: "/usage hello" })).body;
  assert.equal(manual.status, "started");
  assert.equal((await request("/api/run-now", "POST", { accountId: agy.id, prompt: "Overlapping" })).body.status, "skipped_active_turn");
  const firstConversationId = await until(async () => (await account(agy.id))?.thread.sessionId);
  assert.match(firstConversationId, /^[a-f0-9-]{36}$/i);

  const sendLogs = (await logs(agy.id)).filter(({ action }) => action === "send");
  assert.equal(sendLogs.length, 1);
  assert.equal(sendLogs[0].model, "gemini-4-hydrogen-low");
  assert.equal(sendLogs[0].mode, "plan");
  assert.equal(sendLogs[0].disableSlash, true);
  assert.equal(sendLogs[0].useG1Credits, false);
  assert.equal(sendLogs[0].toolPermission, "strict");
  assert.equal(sendLogs[0].leakedSecrets, false);
  assert.equal(sendLogs[0].autoUpdateDisabled, true);

  // 6. Enable account and resume scheduler -> matches 06:00 slot from shared schedule [06:00, 11:00, 16:00, 21:00]!
  assert.equal((await request(`/api/accounts/${agy.id}`, "PATCH", { enabled: true })).status, 200);
  await request("/api/scheduler/resume", "POST");
  const scheduledRun = await until(async () => (await runs()).find((run) => run.reason === "scheduled" && run.accountId === agy.id && run.status === "completed"));
  assert.equal(scheduledRun.scheduledTime, "06:00");
  assert.equal(scheduledRun.threadId, firstConversationId);
  const allSends = (await logs(agy.id)).filter(({ action }) => action === "send");
  assert.equal(allSends.length, 2);
  assert.equal(allSends[1].conversation, firstConversationId);
  assert.match(allSends[1].prompt, /Scheduled Antigravity window ping/);

  // Restarting does not duplicate the already-fired 06:00 slot.
  await stop(app);
  await startApp(agyBinary);
  await delay(300);
  assert.equal((await logs(agy.id)).filter(({ action }) => action === "send").length, 2);
  await request("/api/scheduler/pause", "POST");

  // 7. Logout & removal (including removal during an active send).
  assert.equal((await request("/api/auth/logout", "POST", { accountId: agy.id })).status, 200);
  assert.equal((await request(`/api/auth/status?accountId=${agy.id}`)).body.loggedIn, false);
  assert.equal((await request(`/api/accounts/${agy.id}`, "DELETE")).status, 200);
  await assert.rejects(readFile(path.join(homes, agy.id, "fixture-log")), { code: "ENOENT" });

  const removing = (await request("/api/accounts", "POST", { provider: "antigravity", label: "Removing Active" })).body.account;
  await writeFile(path.join(homes, removing.id, "fixture-identity"), "active@example.invalid");
  await writeFile(path.join(homes, removing.id, "fixture-send-delay"), "4000");
  const activeRun = (await request("/api/run-now", "POST", { accountId: removing.id, prompt: "Interrupt me" })).body;
  assert.equal(activeRun.status, "started");
  await until(() => logs(removing.id).catch(() => []), (entries) => entries.some(({ action }) => action === "send"));
  assert.equal((await request(`/api/accounts/${removing.id}`, "DELETE")).status, 200);
  await assert.rejects(readFile(path.join(homes, removing.id, "fixture-log")), { code: "ENOENT" });
});
