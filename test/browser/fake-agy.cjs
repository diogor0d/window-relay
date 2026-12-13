const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const home = process.env.HOME;
const rawArgs = process.argv.slice(2);
const args = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === "--log-file") {
    i += 1;
    continue;
  }
  args.push(rawArgs[i]);
}
const read = (name) => {
  const file = path.join(home, name);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : null;
};
const log = (entry) => appendFileSync(path.join(home, "fixture-log"), `${JSON.stringify(entry)}\n`);

if (args[0] === "--version") {
  console.log("1.5.30");
  process.exit(0);
}

if (args[0] === "login" && args.includes("--status")) {
  const identity = read("fixture-identity");
  if (!identity) {
    console.error("Error: not signed in; run 'agy login' to sign in");
    process.exit(1);
  }
  console.log(`Signed in as ${identity} (Google OAuth).`);
  process.exit(0);
}

if (args[0] === "login" && args.includes("--no-browser")) {
  const state = "fixture-state-1234567890";
  const challenge = "c".repeat(43);
  console.log("Open this URL in a browser to sign in with Google:\n");
  console.log(`  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=${challenge}&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=${state}`);
  console.error("PRIVATE_AGY_LOGIN_DIAGNOSTIC");
  console.log("\nPaste the authorization code (or full callback URL) and press Enter:");
  let received = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    received += chunk;
    if (!received.includes("\n")) return;
    const submitted = received.split("\n")[0].trim();
    const ok = submitted === "fixture-agy-code"
      || submitted === `https://antigravity.google/oauth-callback?code=fixture-agy-code&state=${state}`;
    if (!ok) {
      console.error("Error: invalid authorization code");
      process.exit(1);
    }
    writeFileSync(path.join(home, "fixture-identity"), "browser-agy@example.invalid");
    console.log("SECRET_AGY_TOKEN=should-never-leak");
    process.exit(0);
  });
  process.stdin.resume();
  return;
}

if (args[0] === "logout") {
  rmSync(path.join(home, "fixture-identity"), { force: true });
  log({ action: "logout" });
  console.log("Signed out.");
  process.exit(0);
}

if (args[0] === "models") {
  if (!read("fixture-identity")) {
    console.error("Authentication required. Please visit the URL to log in:");
    process.exit(1);
  }
  log({ action: "models" });
  process.stderr.write("Fetching available models...\n");
  console.log([
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
    "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
    "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
    "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
    "claude-opus-5-5-high\tClaude Opus 5.5 (High)"
  ].join("\n"));
  process.exit(0);
}

if (args[0] === "usage" && args.includes("--json")) {
  if (!read("fixture-identity")) {
    console.error("Authentication required. Please visit the URL to log in:");
    process.exit(1);
  }
  log({ action: "usage" });
  const raw = read("fixture-quota");
  const config = raw ? JSON.parse(raw) : { gemini5h: 5, geminiWeekly: 14, thirdParty5h: null, thirdPartyWeekly: null };
  const now = Number.isFinite(config.now) ? config.now : Date.now();
  const fiveHourReset = new Date(now + 4 * 3600_000).toISOString();
  const weeklyReset = new Date(now + 5 * 86_400_000).toISOString();
  const bucket = (id, name, window, used, reset) => (used === null || used === undefined)
    ? { id, name, window, remaining_fraction: 1 }
    : { id, name, window, remaining_fraction: Math.max(0, Math.min(1, (100 - used) / 100)), reset_time: reset };
  console.log(JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    response: "",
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
              bucket("gemini-weekly", "Weekly Limit Remaining", "weekly", config.geminiWeekly, weeklyReset),
              bucket("gemini-5h", "Five Hour Limit Remaining", "5h", config.gemini5h, fiveHourReset)
            ]
          },
          {
            name: "Claude and GPT models",
            buckets: [
              bucket("3p-weekly", "Weekly Limit Remaining", "weekly", config.thirdPartyWeekly, weeklyReset),
              bucket("3p-5h", "Five Hour Limit Remaining", "5h", config.thirdParty5h, fiveHourReset)
            ]
          }
        ]
      }
    }
  }));
  process.exit(0);
}

const printArg = args.find((arg) => arg.startsWith("--print="));
if (printArg) {
  if (!read("fixture-identity")) {
    console.error("Authentication required. Please visit the URL to log in:");
    process.exit(1);
  }
  const prompt = printArg.slice("--print=".length);
  const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : null;
  const conversation = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : null;
  const mode = args.includes("--mode") ? args[args.indexOf("--mode") + 1] : null;
  const settings = args.includes("--settings") ? JSON.parse(args[args.indexOf("--settings") + 1]) : null;
  const disableSlash = args.includes("--disable-slash-commands");
  const leakedSecrets = Boolean(process.env.TELEGRAM_BOT_TOKEN || process.env.WINDOWRELAY_HA_TOKEN || process.env.GEMINI_API_KEY);
  const conversationId = conversation || randomUUID();
  log({
    action: "send",
    prompt,
    model,
    conversation,
    conversationId,
    mode,
    disableSlash,
    useG1Credits: settings?.useG1Credits,
    toolPermission: settings?.toolPermission,
    leakedSecrets,
    autoUpdateDisabled: process.env.AGY_CLI_DISABLE_AUTO_UPDATE === "true"
  });
  const sendDelay = Number(read("fixture-send-delay") || "120");
  setTimeout(() => {
    if (read("fixture-fail-session") && conversation) {
      console.log(JSON.stringify({ conversation_id: "", status: "ERROR", response: "", error: "conversation not found" }));
      process.exit(1);
    }
    console.log(JSON.stringify({
      conversation_id: conversationId,
      status: "SUCCESS",
      response: `Acknowledged (${model}): ${prompt.slice(0, 60)}`,
      duration_seconds: 0.1,
      num_turns: conversation ? 2 : 1,
      usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 }
    }));
    process.exit(0);
  }, sendDelay);
  return;
}

console.error(`Unexpected fake-agy args: ${args.join(" ")}`);
process.exit(2);
