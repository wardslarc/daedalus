/**
 * Pure usage readings and quota/limit evaluation (SPEC#Usage and quota, ADR 0005, T8.1).
 * No I/O, no side effects.
 */

export type ClaudeRateLimitWindow = {
  utilization: number;
  resetsAt: number | null;
  status: string;
};

export type ClaudeRateLimitReading = {
  fiveHour: ClaudeRateLimitWindow | null;
  sevenDay: ClaudeRateLimitWindow | null;
  overageStatus: string | null;
  readAt: string;
};

export type AntigravityManualUsage = {
  percentage: number | null;
  usedUp: boolean;
  updatedAt: string | null;
};

export type UsageSnapshot = {
  claude: {
    reading: ClaudeRateLimitReading | null;
    weeklyCapPct: number | null;
  };
  antigravity: AntigravityManualUsage;
};

export type ClaudeLimitState =
  | { status: "unknown" }
  | {
      status: "ok" | "warning" | "limited";
      reason?: string;
      fiveHourPct: number | null;
      sevenDayPct: number | null;
    };

export type AntigravityQuotaState =
  | { status: "unknown" }
  | { status: "ok"; percentage: number }
  | { status: "used_up"; percentage: number | null };

export type ResolveTaskProviderResult =
  | {
      allowed: true;
      provider: "claude" | "antigravity";
      fellBackFromAntigravity: boolean;
    }
  | {
      allowed: false;
      reason: string;
    };

const HOUR_MS = 60 * 60 * 1000;
const FIVE_HOUR_MAX_LEAD_MS = 6 * HOUR_MS;
const SEVEN_DAY_MAX_LEAD_MS = (7 * 24 + 1) * HOUR_MS;

function parseRateLimitWindow(
  raw: unknown,
  readAtMs: number,
  maxLeadMs: number,
): ClaudeRateLimitWindow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const utilization = obj.utilization;
  const status = obj.status;
  if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0) {
    return null;
  }
  if (typeof status !== "string" || status.trim().length === 0) {
    return null;
  }
  const resetsAt =
    typeof obj.resetsAt === "number" && Number.isFinite(obj.resetsAt) ? obj.resetsAt : null;
  if (resetsAt !== null && (!Number.isFinite(readAtMs) || resetsAt * 1000 > readAtMs + maxLeadMs)) {
    return null;
  }
  return {
    utilization,
    resetsAt,
    status: status.trim(),
  };
}

/**
 * Defensively parses `meta["_claude/rateLimit"]` from an ACP `usage_update` event.
 * Missing or malformed keys return `null`, never throw (ADR 0005).
 */
export function parseClaudeRateLimitMeta(
  meta: unknown,
  readAt: string = new Date().toISOString(),
): ClaudeRateLimitReading | null {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const rateLimit = (meta as Record<string, unknown>)["_claude/rateLimit"];
  if (!rateLimit || typeof rateLimit !== "object" || Array.isArray(rateLimit)) return null;

  const rlObj = rateLimit as Record<string, unknown>;
  const windowsRaw = rlObj.unifiedWindows;
  const windowsObj =
    windowsRaw && typeof windowsRaw === "object" && !Array.isArray(windowsRaw)
      ? (windowsRaw as Record<string, unknown>)
      : null;

  const readAtMs = Date.parse(readAt);
  const fiveHour = windowsObj
    ? parseRateLimitWindow(windowsObj.five_hour, readAtMs, FIVE_HOUR_MAX_LEAD_MS)
    : null;
  const sevenDay = windowsObj
    ? parseRateLimitWindow(windowsObj.seven_day, readAtMs, SEVEN_DAY_MAX_LEAD_MS)
    : null;

  if (!fiveHour && !sevenDay) return null;

  const overageStatus =
    typeof rlObj.overageStatus === "string" && rlObj.overageStatus.trim().length > 0
      ? rlObj.overageStatus.trim()
      : null;

  return {
    fiveHour,
    sevenDay,
    overageStatus,
    readAt,
  };
}

function isWindowActive(win: ClaudeRateLimitWindow | null, nowMs: number): win is ClaudeRateLimitWindow {
  if (!win) return false;
  if (win.resetsAt !== null && win.resetsAt * 1000 <= nowMs) return false;
  return true;
}

function toPct(win: ClaudeRateLimitWindow | null): number | null {
  return win ? Math.round(win.utilization * 100) : null;
}

/**
 * Evaluates Claude's latest ACP rate-limit windows against provider limits and the owner's weekly cap.
 */
export function evaluateClaudeLimit(
  claude: UsageSnapshot["claude"],
  nowMs: number = Date.now(),
): ClaudeLimitState {
  const reading = claude.reading;
  if (!reading) return { status: "unknown" };

  const activeFiveHour = isWindowActive(reading.fiveHour, nowMs) ? reading.fiveHour : null;
  const activeSevenDay = isWindowActive(reading.sevenDay, nowMs) ? reading.sevenDay : null;

  if (!activeFiveHour && !activeSevenDay) {
    return { status: "unknown" };
  }

  const fiveHourPct = toPct(activeFiveHour);
  const sevenDayPct = toPct(activeSevenDay);

  if (activeFiveHour && activeFiveHour.status !== "allowed" && activeFiveHour.status !== "allowed_warning") {
    return {
      status: "limited",
      reason: `Claude 5-hour window is ${activeFiveHour.status} (${fiveHourPct ?? 100}%).`,
      fiveHourPct,
      sevenDayPct,
    };
  }
  if (activeSevenDay && activeSevenDay.status !== "allowed" && activeSevenDay.status !== "allowed_warning") {
    return {
      status: "limited",
      reason: `Claude 7-day window is ${activeSevenDay.status} (${sevenDayPct ?? 100}%).`,
      fiveHourPct,
      sevenDayPct,
    };
  }
  if (activeFiveHour && activeFiveHour.utilization >= 1) {
    return {
      status: "limited",
      reason: `Claude 5-hour usage reached ${fiveHourPct ?? 100}%.`,
      fiveHourPct,
      sevenDayPct,
    };
  }
  if (activeSevenDay && activeSevenDay.utilization >= 1) {
    return {
      status: "limited",
      reason: `Claude 7-day usage reached ${sevenDayPct ?? 100}%.`,
      fiveHourPct,
      sevenDayPct,
    };
  }
  if (
    claude.weeklyCapPct !== null &&
    activeSevenDay &&
    activeSevenDay.utilization * 100 >= claude.weeklyCapPct
  ) {
    return {
      status: "limited",
      reason: `Claude 7-day usage (${sevenDayPct}%) reached the weekly cap (${claude.weeklyCapPct}%).`,
      fiveHourPct,
      sevenDayPct,
    };
  }

  if (activeFiveHour?.status === "allowed_warning" || activeSevenDay?.status === "allowed_warning") {
    return {
      status: "warning",
      reason: "Claude rate limit is approaching threshold.",
      fiveHourPct,
      sevenDayPct,
    };
  }

  return {
    status: "ok",
    fiveHourPct,
    sevenDayPct,
  };
}

/**
 * Evaluates Antigravity's manual quota entry.
 */
export function evaluateAntigravityQuota(ag: AntigravityManualUsage): AntigravityQuotaState {
  if (ag.usedUp || (ag.percentage !== null && ag.percentage >= 100)) {
    return { status: "used_up", percentage: ag.percentage };
  }
  if (ag.percentage === null) {
    return { status: "unknown" };
  }
  return { status: "ok", percentage: ag.percentage };
}

/**
 * Resolves which provider should run an agent task given current usage and quota limits.
 * - At Claude's limit, no new agent task starts.
 * - When Antigravity is used up, `[gemini]` tasks fall back to Claude.
 */
export function resolveTaskProvider(input: {
  taskTag: "claude" | "gemini";
  usage: UsageSnapshot;
  nowMs?: number;
}): ResolveTaskProviderResult {
  const claudeState = evaluateClaudeLimit(input.usage.claude, input.nowMs);
  if (claudeState.status === "limited") {
    return {
      allowed: false,
      reason: claudeState.reason ?? "Claude usage limit reached; queue is paused.",
    };
  }

  if (input.taskTag === "claude") {
    return {
      allowed: true,
      provider: "claude",
      fellBackFromAntigravity: false,
    };
  }

  const agState = evaluateAntigravityQuota(input.usage.antigravity);
  if (agState.status === "used_up") {
    return {
      allowed: true,
      provider: "claude",
      fellBackFromAntigravity: true,
    };
  }

  return {
    allowed: true,
    provider: "antigravity",
    fellBackFromAntigravity: false,
  };
}
