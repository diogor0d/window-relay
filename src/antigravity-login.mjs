import { randomUUID } from "node:crypto";
import { AntigravityError, stripAnsi } from "./antigravity.mjs";

export function antigravityAuthorizationUrl(output) {
  const text = stripAnsi(output);
  for (const match of text.matchAll(/https:\/\/[^\s<>"'\x00-\x1f]+(?=\s|$|[<>"'\x00-\x1f])/g)) {
    try {
      const url = new URL(match[0]);
      if (url.origin !== "https://accounts.google.com"
        || url.pathname !== "/o/oauth2/auth"
        || url.username || url.password || url.hash) continue;
      const params = url.searchParams;
      if ([...params.keys()].some((key) => params.getAll(key).length !== 1)
        || params.get("redirect_uri") !== "https://antigravity.google/oauth-callback"
        || params.get("response_type") !== "code"
        || params.get("code_challenge_method") !== "S256"
        || !/^[\w-]{12,256}$/.test(params.get("state") || "")
        || !/^[\w-]{43,128}$/.test(params.get("code_challenge") || "")) continue;
      return url.href;
    } catch {}
  }
  return "";
}

export function validateAntigravityLoginInput(input, expectedState = "") {
  if (typeof input !== "string") throw new AntigravityError("login-code");
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n\x00-\x1f]/.test(trimmed)) {
    throw new AntigravityError("login-code");
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new AntigravityError("login-code");
    }
    if (parsed.origin !== "https://antigravity.google"
      || parsed.pathname !== "/oauth-callback"
      || parsed.username || parsed.password || parsed.hash) {
      throw new AntigravityError("login-code");
    }
    const code = parsed.searchParams.get("code") || "";
    const state = parsed.searchParams.get("state") || "";
    if (!/^[A-Za-z0-9._~+/=-]{8,}$/.test(code)) throw new AntigravityError("login-code");
    if (expectedState && state && state !== expectedState) throw new AntigravityError("login-code");
    return trimmed;
  }
  if (!/^[A-Za-z0-9._~+/=-]{8,}$/.test(trimmed)) {
    throw new AntigravityError("login-code");
  }
  return trimmed;
}

// Keep only safe progress metadata; CLI output and submitted codes are never returned or persisted.
export function beginAntigravityLogin({ accountId, spawnLogin, verify, signal, timeoutMs = 10 * 60_000 }) {
  const session = {
    id: randomUUID(),
    accountId,
    provider: "antigravity",
    status: "running",
    phase: "preparing",
    startedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + timeoutMs).toISOString(),
    finishedAt: null
  };
  let url = "";
  let state = "";
  let child;
  let stopReason;
  const controller = new AbortController();
  function stop(reason) {
    stopReason ||= reason;
    controller.abort();
  }
  const abort = () => stop("cancelled");
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => stop("expired"), timeoutMs);

  const done = (async () => {
    if (signal?.aborted) throw new AntigravityError("interrupted");
    await new Promise((resolve, reject) => {
      child = spawnLogin();
      let output = "";
      let bytes = 0;
      let killTimer;
      const terminate = () => {
        try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
        killTimer = setTimeout(() => {
          try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
        }, 500);
      };
      controller.signal.addEventListener("abort", terminate, { once: true });
      const append = (chunk) => {
        bytes += chunk.length;
        if (bytes > 64_000) return stop("failed");
        if (url) return;
        output += chunk.toString("utf8");
        const found = antigravityAuthorizationUrl(output);
        if (found) {
          url = found;
          state = new URL(url).searchParams.get("state") || "";
          session.phase = "authorize";
          output = "";
        }
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);
      child.stdin.on("error", () => {});
      child.once("error", () => reject(new AntigravityError("unavailable")));
      child.once("close", (code) => {
        controller.signal.removeEventListener("abort", terminate);
        clearTimeout(killTimer);
        output = "";
        if (controller.signal.aborted || code !== 0) reject(new AntigravityError("failed"));
        else resolve();
      });
      if (controller.signal.aborted) terminate();
    });
    url = "";
    state = "";
    session.phase = "verifying";
    await verify(controller.signal);
    if (controller.signal.aborted) throw new AntigravityError("interrupted");
    session.status = "completed";
    session.phase = "ready";
  })().catch(() => {
    session.status = stopReason || "failed";
    session.phase = session.status;
  }).finally(() => {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    url = "";
    state = "";
    session.finishedAt = new Date().toISOString();
  });

  return {
    done,
    view: () => ({ ...session, url: session.status === "running" && session.phase === "authorize" ? url : "" }),
    submit(code) {
      if (session.status !== "running" || session.phase !== "authorize" || !child?.stdin.writable) {
        throw new AntigravityError("login-session");
      }
      const validated = validateAntigravityLoginInput(code, state);
      session.phase = "verifying";
      url = "";
      child.stdin.write(`${validated}\n`);
    },
    cancel: () => stop("cancelled")
  };
}
