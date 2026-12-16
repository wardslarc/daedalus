import { describe, expect, it } from "vitest";
import {
  evaluateAntigravityQuota,
  evaluateClaudeLimit,
  parseClaudeRateLimitMeta,
  resolveTaskProvider,
  type UsageSnapshot,
} from "../src/usage.js";

function makeSnapshot(over?: Partial<UsageSnapshot>): UsageSnapshot {
  return {
    claude: {
      reading: null,
      weeklyCapPct: null,
      ...(over?.claude ?? {}),
    },
    antigravity: {
      percentage: null,
      usedUp: false,
      updatedAt: null,
      ...(over?.antigravity ?? {}),
    },
  };
}

describe("usage readings and limits (T8.1)", () => {
  it("parseClaudeRateLimitMeta parses _claude/rateLimit defensively and returns null on missing/malformed", () => {
    expect(parseClaudeRateLimitMeta(null)).toBeNull();
    expect(parseClaudeRateLimitMeta({})).toBeNull();
    expect(parseClaudeRateLimitMeta({ "_claude/rateLimit": { unifiedWindows: {} } })).toBeNull();

    const parsed = parseClaudeRateLimitMeta(
      {
        "_claude/rateLimit": {
          overageStatus: "rejected",
          unifiedWindows: {
            five_hour: { utilization: 0.91, resetsAt: 1_800_000_000, status: "allowed_warning" },
            seven_day: { utilization: 0.66, resetsAt: 1_800_500_000, status: "allowed" },
          },
        },
      },
      "2026-12-16T07:00:00.000Z",
    );

    expect(parsed).toEqual({
      overageStatus: "rejected",
      readAt: "2026-12-16T07:00:00.000Z",
      fiveHour: { utilization: 0.91, resetsAt: 1_800_000_000, status: "allowed_warning" },
      sevenDay: { utilization: 0.66, resetsAt: 1_800_500_000, status: "allowed" },
    });
  });

  it("evaluateClaudeLimit returns 'unknown' when reading is missing or windows are expired", () => {
    expect(evaluateClaudeLimit({ reading: null, weeklyCapPct: null })).toEqual({ status: "unknown" });
    expect(
      evaluateClaudeLimit(
        {
          reading: {
            fiveHour: { utilization: 1.0, resetsAt: 1000, status: "rejected" },
            sevenDay: null,
            overageStatus: null,
            readAt: "2026-12-16T00:00:00.000Z",
          },
          weeklyCapPct: null,
        },
        2000 * 1000,
      ),
    ).toEqual({ status: "unknown" });
  });

  it("evaluateClaudeLimit detects provider rejection, utilization >= 1, and weeklyCapPct", () => {
    const nowMs = 1_700_000_000 * 1000;
    const rejected = evaluateClaudeLimit(
      {
        reading: {
          fiveHour: { utilization: 1.0, resetsAt: 1_800_000_000, status: "rejected" },
          sevenDay: { utilization: 0.5, resetsAt: 1_800_500_000, status: "allowed" },
          overageStatus: null,
          readAt: "2026-12-16T00:00:00.000Z",
        },
        weeklyCapPct: null,
      },
      nowMs,
    );
    expect(rejected.status).toBe("limited");

    const capped = evaluateClaudeLimit(
      {
        reading: {
          fiveHour: { utilization: 0.2, resetsAt: 1_800_000_000, status: "allowed" },
          sevenDay: { utilization: 0.75, resetsAt: 1_800_500_000, status: "allowed" },
          overageStatus: null,
          readAt: "2026-12-16T00:00:00.000Z",
        },
        weeklyCapPct: 75,
      },
      nowMs,
    );
    expect(capped.status).toBe("limited");
  });

  it("evaluateAntigravityQuota returns 'unknown' when unset, 'ok' when under 100, and 'used_up' when marked", () => {
    expect(evaluateAntigravityQuota({ percentage: null, usedUp: false, updatedAt: null })).toEqual({
      status: "unknown",
    });
    expect(evaluateAntigravityQuota({ percentage: 45, usedUp: false, updatedAt: "2026-12-16" })).toEqual({
      status: "ok",
      percentage: 45,
    });
    expect(evaluateAntigravityQuota({ percentage: 45, usedUp: true, updatedAt: "2026-12-16" })).toEqual({
      status: "used_up",
      percentage: 45,
    });
    expect(evaluateAntigravityQuota({ percentage: 100, usedUp: false, updatedAt: "2026-12-16" })).toEqual({
      status: "used_up",
      percentage: 100,
    });
  });

  it("resolveTaskProvider refuses runs at Claude limit and moves [gemini] tasks to Claude when Antigravity is used up", () => {
    const nowMs = 1_700_000_000 * 1000;

    // Missing readings -> allowed on requested provider
    expect(resolveTaskProvider({ taskTag: "gemini", usage: makeSnapshot(), nowMs })).toEqual({
      allowed: true,
      provider: "antigravity",
      fellBackFromAntigravity: false,
    });

    // Antigravity used up -> [gemini] moves to Claude
    expect(
      resolveTaskProvider({
        taskTag: "gemini",
        usage: makeSnapshot({
          antigravity: { percentage: 100, usedUp: true, updatedAt: "2026-12-16T00:00:00.000Z" },
        }),
        nowMs,
      }),
    ).toEqual({
      allowed: true,
      provider: "claude",
      fellBackFromAntigravity: true,
    });

    // At Claude limit -> refuses both claude and gemini tasks
    const limitedUsage = makeSnapshot({
      claude: {
        reading: {
          fiveHour: { utilization: 1, resetsAt: 1_800_000_000, status: "rejected" },
          sevenDay: { utilization: 0.4, resetsAt: 1_800_500_000, status: "allowed" },
          overageStatus: null,
          readAt: "2026-12-16T00:00:00.000Z",
        },
        weeklyCapPct: null,
      },
    });
    expect(resolveTaskProvider({ taskTag: "claude", usage: limitedUsage, nowMs })).toMatchObject({
      allowed: false,
    });
    expect(resolveTaskProvider({ taskTag: "gemini", usage: limitedUsage, nowMs })).toMatchObject({
      allowed: false,
    });
  });
});
