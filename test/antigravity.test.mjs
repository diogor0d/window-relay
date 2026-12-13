import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  antigravityEnv,
  antigravityPoolForModel,
  chooseAntigravityModel,
  parseAntigravityAuthStatus,
  parseAntigravityModels,
  parseAntigravityRunResult,
  parseAntigravityUsage
} from "../src/antigravity.mjs";
import {
  antigravityAuthorizationUrl,
  beginAntigravityLogin,
  validateAntigravityLoginInput
} from "../src/antigravity-login.mjs";
import { quotaAvailability } from "../src/quota-recovery.mjs";
import { buildUsageMetrics } from "../src/usage-metrics.mjs";
import { accountWindow, antigravityLoginPresentation } from "../public/app.js";

const SAMPLE_USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t86%\t2026-12-19T04:04:29Z\nGemini Models\tFive Hour Limit Remaining\t95%\t2026-12-13T20:00:26Z\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.8610117435455322, reset_time: "2026-12-19T04:04:29Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9472131133079529, reset_time: "2026-12-13T20:00:26Z" }
          ]
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 }
          ]
        }
      ]
    }
  }
});

const SAMPLE_MODELS_OUTPUT = `\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)
claude-opus-5-5-high           Claude Opus 5.5 (High)
`;

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 0;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.written = "";
  child.stdin.on("data", (chunk) => { child.written += chunk.toString("utf8"); });
  child.kill = () => {
    if (child.ended) return;
    child.ended = true;
    queueMicrotask(() => child.emit("close", 143));
  };
  return child;
}

test("parses agy login --status output and strips secrets from child env", () => {
  const signedIn = parseAntigravityAuthStatus({
    code: 0,
    stdout: "Signed in as Example.User@gmail.com (Google OAuth).\n"
  });
  assert.equal(signedIn.loggedIn, true);
  assert.equal(signedIn.mode, "antigravity");
  assert.match(signedIn.identity, /^[a-f0-9]{64}$/);
  assert.equal(signedIn.detail.includes("Example.User"), false);

  const signedOut = parseAntigravityAuthStatus({
    code: 1,
    stderr: "Error: not signed in; run 'agy login' to sign in\n"
  });
  assert.equal(signedOut.loggedIn, false);
  assert.equal(signedOut.mode, "none");
  assert.equal(signedOut.probeUnavailable, undefined);

  const timedOut = parseAntigravityAuthStatus({ code: -1, timedOut: true });
  assert.equal(timedOut.probeUnavailable, true);

  const env = antigravityEnv("/data/antigravity-accounts/acct_1", {
    PATH: "/usr/local/bin:/usr/bin",
    TELEGRAM_BOT_TOKEN: "secret-tg",
    WINDOWRELAY_HA_TOKEN: "secret-ha",
    GEMINI_API_KEY: "secret-gemini",
    CODEX_HOME: "/data/codex-home"
  });
  assert.equal(env.HOME, "/data/antigravity-accounts/acct_1");
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(env.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(env.WINDOWRELAY_HA_TOKEN, undefined);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.CODEX_HOME, undefined);
});

test("parses agy models output and chooses cheapest Gemini model by default", () => {
  const models = parseAntigravityModels(SAMPLE_MODELS_OUTPUT);
  assert.equal(models.length, 6);
  assert.equal(chooseAntigravityModel(models).model, "gemini-4-hydrogen-low");
  assert.equal(chooseAntigravityModel(models, "claude-sonnet-5-5-low").model, "claude-sonnet-5-5-low");
  assert.equal(antigravityPoolForModel("gemini-4-hydrogen-low"), "gemini");
  assert.equal(antigravityPoolForModel("claude-sonnet-5-5-low"), "3p");
  assert.throws(() => chooseAntigravityModel(models, "nonexistent-model"), { code: "invalid-model" });
});

test("parses real agy usage --json output for Gemini and 3p quota pools", () => {
  const now = Date.parse("2026-12-13T15:20:00Z");
  const gemini = parseAntigravityUsage(SAMPLE_USAGE_JSON, { pool: "gemini", now });
  assert.equal(gemini.sessionInactive, false);
  assert.equal(gemini.rateLimits.planType, "Gemini Models");
  assert.equal(gemini.rateLimits.primary.usedPercent, 5);
  assert.equal(gemini.rateLimits.primary.windowDurationMins, 300);
  assert.equal(gemini.rateLimits.primary.resetsAt, Math.round(Date.parse("2026-12-13T20:00:26Z") / 1000));
  assert.equal(gemini.rateLimits.secondary.usedPercent, 14);
  assert.equal(gemini.rateLimits.secondary.windowDurationMins, 10080);
  assert.equal(gemini.rateLimitsByLimitId["3p"].sessionInactive, true);
  assert.equal(gemini.rateLimitsByLimitId["3p"].primary, null);

  const thirdParty = parseAntigravityUsage(SAMPLE_USAGE_JSON, { pool: "3p", now });
  assert.equal(thirdParty.sessionInactive, true);
  assert.equal(thirdParty.weeklyInactive, true);
  assert.equal(thirdParty.rateLimits.primary, null);
  assert.equal(thirdParty.rateLimits.secondary, null);

  assert.throws(() => parseAntigravityUsage("not json"), { code: "quota-format" });
  assert.throws(() => parseAntigravityUsage(JSON.stringify({ status: "ERROR", error: "Authentication required" })), { code: "auth-expired" });
});

test("parses agy --print --output-format json results and classifies errors", () => {
  const ok = parseAntigravityRunResult(JSON.stringify({
    conversation_id: "055a398f-db14-4c5f-abbb-1bf03f8120a7",
    status: "SUCCESS",
    response: "Acknowledged.\n",
    usage: { total_tokens: 42 }
  }), "", 0, false);
  assert.equal(ok.conversationId, "055a398f-db14-4c5f-abbb-1bf03f8120a7");
  assert.equal(ok.reply, "Acknowledged.");

  assert.throws(() => parseAntigravityRunResult(JSON.stringify({
    status: "ERROR", error: "invalid model selection: model foo is not recognized as a known model"
  }), "", 1, false), { code: "invalid-model" });
  assert.throws(() => parseAntigravityRunResult("", "Authentication required", 1, false), { code: "auth-expired" });
  assert.throws(() => parseAntigravityRunResult(JSON.stringify({
    status: "ERROR", error: "quota exhausted"
  }), "", 1, false), { code: "usage-limit" });
  assert.throws(() => parseAntigravityRunResult(JSON.stringify({
    status: "ERROR", error: "conversation not found"
  }), "", 1, true), { code: "session-missing" });
});

test("validates Google OAuth URLs, codes, callback URLs, and login lifecycle without leaking secrets", async () => {
  const validUrl = "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge="
    + "c".repeat(43)
    + "&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=StateValue123456";
  assert.equal(antigravityAuthorizationUrl(`Open this URL:\n  ${validUrl}\nPaste code:`), validUrl);
  assert.equal(antigravityAuthorizationUrl("https://evil.example/o/oauth2/auth?redirect_uri=https://antigravity.google/oauth-callback"), "");

  assert.equal(antigravityLoginPresentation({ status: "running", phase: "authorize", url: validUrl }).url, validUrl);
  assert.equal(antigravityLoginPresentation({ status: "running", phase: "authorize", url: "https://evil.example/oauth" }).url, "");

  assert.equal(validateAntigravityLoginInput("4/0A-valid_code-12345", "StateValue123456"), "4/0A-valid_code-12345");
  const callback = "https://antigravity.google/oauth-callback?code=4%2F0A-valid_code&state=StateValue123456";
  assert.equal(validateAntigravityLoginInput(callback, "StateValue123456"), callback);
  assert.throws(() => validateAntigravityLoginInput("https://antigravity.google/oauth-callback?code=4%2F0A-valid&state=WrongState", "StateValue123456"), { code: "login-code" });
  assert.throws(() => validateAntigravityLoginInput("https://evil.example/oauth-callback?code=12345678", "StateValue123456"), { code: "login-code" });
  assert.throws(() => validateAntigravityLoginInput("code123456\n/usage", "StateValue123456"), { code: "login-code" });

  let child;
  const login = beginAntigravityLogin({
    accountId: "acct_000000000001",
    spawnLogin: () => (child = fakeChild()),
    verify: async () => "digest"
  });
  child.stdout.write(`Open this URL:\n  ${validUrl}\nPRIVATE_DIAGNOSTIC\n`);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const authView = login.view();
  assert.equal(authView.phase, "authorize");
  assert.equal(authView.url, validUrl);
  assert.equal(JSON.stringify(authView).includes("PRIVATE_DIAGNOSTIC"), false);

  login.submit(callback);
  assert.equal(login.view().phase, "verifying");
  assert.equal(login.view().url, "");
  assert.equal(child.written, `${callback}\n`);
  child.emit("close", 0);
  await login.done;
  assert.equal(login.view().status, "completed");
});

test("supports idle Antigravity quota window in UI, recovery, and usage metrics", () => {
  const now = Date.parse("2026-12-13T15:20:00Z");
  const idleAccount = {
    id: "acct_agy",
    label: "Antigravity Main",
    provider: "antigravity",
    quotaStatus: { live: true, observedAt: new Date(now).toISOString() },
    dashboard: {
      rateLimits: {
        limitId: "gemini",
        planType: "Gemini Models",
        primary: null,
        secondary: null,
        sessionInactive: true,
        weeklyInactive: true,
        updatedAt: new Date(now).toISOString()
      }
    }
  };
  const win = accountWindow(idleAccount);
  assert.equal(win.provider, "antigravity");
  assert.equal(win.sessionInactive, true);
  assert.equal(win.weeklyInactive, true);
  assert.equal(win.stale, false);

  assert.equal(
    quotaAvailability("antigravity", idleAccount.dashboard, { durations: [300, 10080], requiresOrdinaryAllowed: false }, true, now).state,
    "available"
  );

  const metrics = buildUsageMetrics([idleAccount], { provider: "antigravity", now });
  assert.equal(metrics.accounts.length, 1);
  assert.equal(metrics.accounts[0].status, "unsupported");
  assert.equal(metrics.accounts[0].capabilities.tokens, false);
});
