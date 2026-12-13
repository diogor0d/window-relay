const SESSION_MINUTES = 300;
const WEEKLY_MINUTES = 10080;

export const RECOVERY_ALERT_TTL_MS = 10 * 60_000;

function validDuration(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function normalizeQuotaRecovery(value) {
  if (!Array.isArray(value?.durations)) return null;
  return {
    durations: [...new Set(value.durations.filter(validDuration))].sort((a, b) => a - b),
    requiresOrdinaryAllowed: value.requiresOrdinaryAllowed === true,
    recoveredAt: Number.isSafeInteger(value.recoveredAt) && value.recoveredAt > 0 ? value.recoveredAt : null,
    retryAt: Number.isSafeInteger(value.retryAt) && value.retryAt > 0 ? value.retryAt : null
  };
}

// Only complete provider reads can establish recovery. A reset timestamp passing leaves the quota unknown.
export function quotaAvailability(provider, dashboard, previous = null, sessionInactive = false, now = Date.now()) {
  const limits = dashboard?.rateLimits;
  const reported = [limits?.primary, limits?.secondary].filter(window => window != null);
  const current = reported.filter(window => validDuration(window.windowDurationMins)
    && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100
    && Number.isSafeInteger(window.resetsAt) && window.resetsAt > now / 1000);
  const ordinaryBlocked = provider === "codex" && dashboard?.ordinaryUsageAllowed === false;
  if (ordinaryBlocked || (provider === "codex" && limits?.rateLimitReachedType) || current.some(window => window.usedPercent === 100)) {
    return {
      state: "blocked",
      durations: [...new Set([...(previous?.durations ?? []), ...reported.map(window => window.windowDurationMins).filter(validDuration)])]
        .sort((a, b) => a - b),
      requiresOrdinaryAllowed: ordinaryBlocked || previous?.requiresOrdinaryAllowed === true
    };
  }
  const durations = current.map(window => window.windowDurationMins);
  if (provider === "antigravity" && sessionInactive && limits?.weeklyInactive === true
    && limits?.primary === null && limits?.secondary === null) {
    return { state: "available" };
  }
  const missingWindow = previous?.durations.some(duration => !durations.includes(duration)
    && !(["claude", "antigravity"].includes(provider) && duration === SESSION_MINUTES && sessionInactive && limits?.primary === null));
  if (!current.length || current.length !== reported.length || missingWindow
    || (provider === "claude" && !durations.includes(WEEKLY_MINUTES))
    || (previous?.requiresOrdinaryAllowed && dashboard?.ordinaryUsageAllowed !== true)) return { state: "unknown" };
  return { state: "available" };
}

export function readRecoveryNotifier(env) {
  const origin = env.WINDOWRELAY_HA_URL?.trim();
  const token = env.WINDOWRELAY_HA_TOKEN?.trim();
  const service = env.WINDOWRELAY_HA_NOTIFY_SERVICE?.trim();
  if (!origin && !token && !service) return null;
  const url = origin && URL.canParse(origin) ? new URL(origin) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash || !token || !/^mobile_app_[a-z0-9_]+$/.test(service || "")) {
    throw new Error("Set WINDOWRELAY_HA_URL to a Home Assistant origin, WINDOWRELAY_HA_TOKEN to a bearer token, and WINDOWRELAY_HA_NOTIFY_SERVICE to a mobile_app_ action name");
  }
  return { url: new URL(`/api/services/notify/${service}`, url), token };
}

export async function notifyQuotaRecovered(config, account) {
  const provider = account.provider === "claude" ? "Claude"
    : account.provider === "antigravity" ? "Antigravity" : "Codex";
  const id = encodeURIComponent(account.id);
  try {
    const response = await fetch(config.url, {
      method: "POST",
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        title: `Quota available again · ${account.label}`,
        message: `WindowRelay confirmed included ${provider} quota is available again.`,
        data: { tag: `windowrelay-quota-${id}`, url: `nest://relay?account=${id}` }
      })
    });
    if (response.ok) {
      const changedStates = await response.json().catch(() => null);
      return { status: Array.isArray(changedStates) ? "accepted" : "rejected", httpStatus: response.status };
    }
    const retryAfter = response.headers.get("retry-after");
    const retryAt = retryAfter && /^\d+$/.test(retryAfter)
      ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter || "");
    await response.body?.cancel().catch(() => {});
    return {
      status: [408, 429].includes(response.status) || response.status >= 500 ? "retry" : "rejected",
      httpStatus: response.status,
      retryAt: Number.isFinite(retryAt) ? retryAt : null
    };
  } catch {
    // Transport errors can include the endpoint or request details.
    return { status: "retry" };
  }
}
