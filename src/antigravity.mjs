import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

export const ANTIGRAVITY_POLL_MS = 20 * 60_000;
export const ANTIGRAVITY_AUTH_TIMEOUT_MS = 30_000;
export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 45_000;
export const ANTIGRAVITY_MODELS_TIMEOUT_MS = 45_000;
export const ANTIGRAVITY_RUN_TIMEOUT_MS = 120_000;
export const ANTIGRAVITY_REPLY_LIMIT = 4000;
export const ANTIGRAVITY_CONVERSATION_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const ANTIGRAVITY_SAFE_SETTINGS = JSON.stringify({
  toolPermission: "strict",
  allowNonWorkspaceAccess: false,
  useG1Credits: false,
  disableSlashCommands: true
});

const ANSI_ESCAPE_RE = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

// Prefer the lowest-cost Gemini model by default so scheduled pings start the Gemini 5-hour window cheaply.
const ANTIGRAVITY_LOW_COST_ORDER = [
  "gemini-4-hydrogen-low",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-high",
  "gemini-3.8-flash-medium",
  "gemini-3.8-flash-high",
  "gemini-3.7-flash-medium",
  "gemini-3.6-flash-medium",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-4-neon-low",
  "gemini-4-neon-medium",
  "claude-sonnet-5-5-low",
  "claude-sonnet-5-5-medium"
];

export const ANTIGRAVITY_ERRORS = {
  unavailable: "Antigravity CLI (agy) is unavailable.",
  "signed-out": "Sign in to this Antigravity account from Accounts.",
  "auth-expired": "Antigravity sign-in expired. Sign in again from Accounts.",
  busy: "An Antigravity operation is already running for this account.",
  "login-session": "This sign-in attempt is no longer accepting a code. Start sign-in again.",
  "login-code": "Paste the authorization code or callback URL shown by Google for this sign-in attempt.",
  "auth-timeout": "Antigravity's sign-in check timed out.",
  timeout: "Antigravity timed out. No automatic retry was sent.",
  interrupted: "The Antigravity operation was interrupted.",
  "quota-format": "Antigravity's quota response could not be read.",
  "usage-limit": "Antigravity reported a quota or rate limit.",
  "invalid-model": "The selected Antigravity model is unavailable. Select an available model or Automatic in account run settings.",
  "session-missing": "The saved Antigravity conversation is unavailable. The next send will start a new conversation.",
  failed: "Antigravity could not complete the operation."
};

export class AntigravityError extends Error {
  constructor(code, detail = null) {
    super(detail || (Object.hasOwn(ANTIGRAVITY_ERRORS, code) ? ANTIGRAVITY_ERRORS[code] : ANTIGRAVITY_ERRORS.failed));
    this.code = Object.hasOwn(ANTIGRAVITY_ERRORS, code) ? code : "failed";
  }
}

export function stripAnsi(text) {
  return String(text || "").replace(ANSI_ESCAPE_RE, "");
}

export function antigravityEnv(home, baseEnv = process.env) {
  return {
    PATH: baseEnv.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
    TERM: "dumb",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true"
  };
}

export function antigravityPoolForModel(model) {
  return /^(?:claude|gpt)-/i.test(String(model || "").trim()) ? "3p" : "gemini";
}

export function parseAntigravityAuthStatus({ code, stdout = "", stderr = "", timedOut = false }) {
  if (timedOut) {
    return {
      loggedIn: false,
      credentialPresent: false,
      authIssue: false,
      mode: "unknown",
      probeUnavailable: true,
      detail: ANTIGRAVITY_ERRORS["auth-timeout"],
      code: null,
      identity: null
    };
  }
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  if (code === 0) {
    const match = /Signed in as\s+([^\s()]+)(?:\s+\(([^)]+)\))?/i.exec(combined);
    if (match) {
      const email = match[1].trim().toLowerCase();
      const identity = createHash("sha256").update(email).digest("hex");
      return {
        loggedIn: true,
        credentialPresent: true,
        authIssue: false,
        mode: "antigravity",
        detail: "Signed in to Antigravity",
        code: 0,
        identity
      };
    }
    if (/signed in/i.test(combined)) {
      return {
        loggedIn: true,
        credentialPresent: true,
        authIssue: false,
        mode: "antigravity",
        detail: "Signed in to Antigravity",
        code: 0,
        identity: null
      };
    }
  }
  if (code === 1 && /not signed in|run ['"]?agy login['"]?/i.test(combined)) {
    return {
      loggedIn: false,
      credentialPresent: false,
      authIssue: false,
      mode: "none",
      detail: "Signed out of Antigravity",
      code: 1,
      identity: null
    };
  }
  return {
    loggedIn: false,
    credentialPresent: false,
    authIssue: false,
    mode: "unknown",
    probeUnavailable: true,
    detail: "Antigravity sign-in check was unavailable.",
    code: Number.isInteger(code) ? code : null,
    identity: null
  };
}

export function parseAntigravityModels(stdout) {
  const models = new Map();
  const lines = stripAnsi(stdout).split(/[\r\n]+/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /fetching available models/i.test(line)) continue;
    const match = /^([a-z0-9][a-z0-9._-]{1,80})(?:\t+|\s{2,})(.+)$/i.exec(line);
    if (!match) continue;
    const model = match[1].trim();
    const displayName = match[2].trim();
    models.set(model, { model, displayName, pool: antigravityPoolForModel(model) });
  }
  return [...models.values()];
}

export function chooseAntigravityModel(models, configured = "") {
  const available = Array.isArray(models) ? models.filter((entry) => typeof entry?.model === "string" && entry.model) : [];
  const requested = String(configured || "").trim();
  if (requested) {
    const selected = available.find((entry) => entry.model === requested);
    if (!selected) {
      throw new AntigravityError("invalid-model", `Model "${requested}" is unavailable. Select an available model or Automatic in account run settings.`);
    }
    return selected;
  }
  const selected = ANTIGRAVITY_LOW_COST_ORDER.map((id) => available.find((entry) => entry.model === id)).find(Boolean)
    || available.find((entry) => antigravityPoolForModel(entry.model) === "gemini")
    || available[0];
  if (!selected) {
    throw new AntigravityError("invalid-model", "Antigravity returned no selectable models for this account.");
  }
  return selected;
}

function parseJsonEnvelope(stdout) {
  const cleaned = stripAnsi(stdout).trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    const lines = cleaned.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).reverse();
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      try {
        return JSON.parse(line);
      } catch {}
    }
  }
  return null;
}

function groupLimitId(group) {
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  if (buckets.some((bucket) => /^gemini-/i.test(String(bucket?.id || ""))) || /gemini/i.test(String(group?.name || ""))) {
    return "gemini";
  }
  if (buckets.some((bucket) => /^3p-/i.test(String(bucket?.id || ""))) || /claude|gpt/i.test(String(group?.name || ""))) {
    return "3p";
  }
  return String(group?.name || "default").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "default";
}

function parseAntigravityBucket(bucket, duration, nowMs) {
  if (!bucket || typeof bucket !== "object") return { window: null, inactive: false };
  const remaining = Number(bucket.remaining_fraction);
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) {
    throw new AntigravityError("quota-format");
  }
  const usedPercent = Math.max(0, Math.min(100, Math.round((1 - remaining) * 100)));
  const rawReset = typeof bucket.reset_time === "string" ? bucket.reset_time.trim() : "";
  if (!rawReset) {
    if (usedPercent === 0) return { window: null, inactive: true };
    return { window: { usedPercent, resetsAt: null, windowDurationMins: duration }, inactive: false };
  }
  const resetMs = Date.parse(rawReset);
  if (!Number.isFinite(resetMs) || resetMs <= 0 || resetMs > nowMs + (duration + 120) * 60_000) {
    throw new AntigravityError("quota-format");
  }
  return {
    window: {
      usedPercent,
      resetsAt: Math.round(resetMs / 1000),
      windowDurationMins: duration
    },
    inactive: false
  };
}

export function parseAntigravityUsage(stdout, { pool = "gemini", now = Date.now() } = {}) {
  const envelope = parseJsonEnvelope(stdout);
  if (!envelope || typeof envelope !== "object") {
    throw new AntigravityError("quota-format");
  }
  if (envelope.status !== "SUCCESS") {
    const details = String(envelope.error || envelope.response || "");
    if (/authentication required|not signed in|login expired|invalid.?oauth|\b401\b/i.test(details)) {
      throw new AntigravityError("auth-expired");
    }
    throw new AntigravityError("quota-format");
  }
  const groups = envelope?.command?.data?.groups;
  if (!Array.isArray(groups) || !groups.length) {
    throw new AntigravityError("quota-format");
  }
  const rateLimitsByLimitId = {};
  for (const group of groups) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    const fiveHourBucket = buckets.find((bucket) => bucket?.window === "5h" || /-5h$/i.test(String(bucket?.id || "")));
    const weeklyBucket = buckets.find((bucket) => bucket?.window === "weekly" || /-weekly$/i.test(String(bucket?.id || "")));
    if (!fiveHourBucket && !weeklyBucket) continue;
    const primaryParsed = parseAntigravityBucket(fiveHourBucket, 300, now);
    const secondaryParsed = parseAntigravityBucket(weeklyBucket, 10080, now);
    const limitId = groupLimitId(group);
    const limitName = typeof group.name === "string" && group.name.trim() ? group.name.trim() : limitId;
    rateLimitsByLimitId[limitId] = {
      limitId,
      limitName,
      planType: limitName,
      primary: primaryParsed.window,
      secondary: secondaryParsed.window,
      ...(primaryParsed.inactive ? { sessionInactive: true } : {}),
      ...(secondaryParsed.inactive ? { weeklyInactive: true } : {})
    };
  }
  const selected = rateLimitsByLimitId[pool] || rateLimitsByLimitId.gemini || Object.values(rateLimitsByLimitId)[0];
  if (!selected) {
    throw new AntigravityError("quota-format");
  }
  return {
    rateLimits: selected,
    rateLimitsByLimitId,
    sessionInactive: selected.sessionInactive === true,
    weeklyInactive: selected.weeklyInactive === true
  };
}

export function parseAntigravityRunResult(stdout, stderr = "", code = 0, resumed = false) {
  const envelope = parseJsonEnvelope(stdout);
  if (code === 0 && envelope?.status === "SUCCESS" && typeof envelope.response === "string") {
    const conversationId = ANTIGRAVITY_CONVERSATION_ID.test(envelope.conversation_id || "")
      ? envelope.conversation_id
      : null;
    return {
      conversationId,
      reply: stripAnsi(envelope.response).trim().slice(0, ANTIGRAVITY_REPLY_LIMIT),
      usage: envelope.usage && typeof envelope.usage === "object" ? envelope.usage : null
    };
  }
  const details = stripAnsi(JSON.stringify([envelope?.status, envelope?.error, envelope?.response, stderr]));
  if (/authentication required|not signed in|login expired|invalid.?oauth|unauthori[sz]ed|\b401\b/i.test(details)) {
    throw new AntigravityError("auth-expired");
  }
  if (/invalid model|not recognized as a known model/i.test(details)) {
    throw new AntigravityError("invalid-model");
  }
  if (/\brate.?limit\b|quota|usage limit|exhausted|resource_exhausted|\b429\b/i.test(details)) {
    throw new AntigravityError("usage-limit");
  }
  if (resumed && /conversation.*not found|no conversation|session not found/i.test(details)) {
    throw new AntigravityError("session-missing");
  }
  throw new AntigravityError("failed");
}

export function runAntigravityCli(args, {
  binary = "agy",
  cwd,
  env,
  timeoutMs = 30_000,
  signal,
  input = "",
  abortOnAuthPrompt = true
} = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AntigravityError("interrupted"));
    const child = spawn(binary, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true
    });
    let stdout = "";
    let stderr = "";
    let error = null;
    let timedOut = false;
    let killTimer;
    const kill = (sig) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        try { child.kill(sig); } catch {}
      }
    };
    const stop = (reason) => {
      if (error) return;
      error = new AntigravityError(reason);
      if (reason === "timeout") timedOut = true;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 500);
    };
    const timeout = setTimeout(() => stop("timeout"), timeoutMs);
    const abort = () => stop("interrupted");
    signal?.addEventListener("abort", abort, { once: true });

    const checkAuthPrompt = (chunk) => {
      if (!abortOnAuthPrompt || error) return;
      if (/Authentication required\. Please visit the URL to log in/i.test(chunk)) {
        stop("auth-expired");
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (error) return;
      stdout += chunk;
      checkAuthPrompt(chunk);
      if (stdout.length > 512_000) stop("failed");
    });
    child.stderr.on("data", (chunk) => {
      if (error) return;
      stderr += chunk;
      checkAuthPrompt(chunk);
      if (stderr.length > 128_000) stop("failed");
    });
    child.on("error", () => {
      error ||= new AntigravityError("unavailable");
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", abort);
      if (error) {
        if (timedOut) error.timedOut = true;
        reject(error);
      } else {
        resolve({ code: code ?? -1, stdout, stderr, timedOut });
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
