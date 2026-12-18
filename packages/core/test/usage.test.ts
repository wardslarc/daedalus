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
      "2027-01-15T07:00:00.000Z",
    );

    expect(parsed).toEqual({
      overageStatus: "rejected",
      readAt: "2027-01-15T07:00:00.000Z",
      fiveHour: { utilization: 0.91, resetsAt: 1_800_000_000, status: "allowed_warning" },
      sevenDay: { utilization: 0.66, resetsAt: 1_800_500_000, status: "allowed" },
    });
  });

  it("parseClaudeRateLimitMeta refuses too-far resetsAt per window, keeps valid other window, and accepts values inside the limit", () => {
    const readAt = "2026-12-16T07:00:00.000Z";
    const readAtSec = Math.floor(Date.parse(readAt) / 1000);
    const fiveHourMax = readAtSec + 6 * 3600;
    const sevenDayMax = readAtSec + (7 * 24 + 1) * 3600;

    // Exact boundary and just inside limit are accepted
    const atLimit = parseClaudeRateLimitMeta(
      {
        "_claude/rateLimit": {
          overageStatus: "allowed",
          unifiedWindows: {
            five_hour: { utilization: 0.5, resetsAt: fiveHourMax, status: "allowed" },
            seven_day: { utilization: 0.4, resetsAt: sevenDayMax, status: "allowed" },
          },
        },
      },
      readAt,
    );
    expect(atLimit).toEqual({
      overageStatus: "allowed",
      readAt,
      fiveHour: { utilization: 0.5, resetsAt: fiveHourMax, status: "allowed" },
      sevenDay: { utilization: 0.4, resetsAt: sevenDayMax, status: "allowed" },
    });

    const justInside = parseClaudeRateLimitMeta(
      {
        "_claude/rateLimit": {
          unifiedWindows: {
            five_hour: { utilization: 0.5, resetsAt: fiveHourMax - 1, status: "allowed" },
            seven_day: { utilization: 0.4, resetsAt: sevenDayMax - 1, status: "allowed" },
          },
        },
      },
      readAt,
    );
    expect(justInside?.fiveHour?.resetsAt).toBe(fiveHourMax - 1);
    expect(justInside?.sevenDay?.resetsAt).toBe(sevenDayMax - 1);

    // Too-far five_hour is refused while valid seven_day is kept
    const onlyFiveHourTooFar = parseClaudeRateLimitMeta(
      {
        "_claude/rateLimit": {
          unifiedWindows: {
            five_hour: { utilization: 0.9, resetsAt: fiveHourMax + 1, status: "rejected" },
            seven_day: { utilization: 0.3, resetsAt: readAtSec + 3600, status: "allowed" },
          },
        },
      },
      readAt,
    );
    expect(onlyFiveHourTooFar).toEqual({
      overageStatus: null,
      readAt,
      fiveHour: null,
      sevenDay: { utilization: 0.3, resetsAt: readAtSec + 3600, status: "allowed" },
    });

    // Too-far seven_day is refused while valid five_hour is kept
    const onlySevenDayTooFar = parseClaudeRateLimitMeta(
      {
        "_claude/rateLimit": {
          unifiedWindows: {
            five_hour: { utilization: 0.2, resetsAt: readAtSec + 3600, status: "allowed" },
            seven_day: { utilization: 0.95, resetsAt: sevenDayMax + 1, status: "rejected" },
          },
        },
      },
      readAt,
    );
    expect(onlySevenDayTooFar).toEqual({
      overageStatus: null,
      readAt,
      fiveHour: { utilization: 0.2, resetsAt: readAtSec + 3600, status: "allowed" },
      sevenDay: null,
    });

    // Both windows too far -> null
    expect(
      parseClaudeRateLimitMeta(
        {
          "_claude/rateLimit": {
            unifiedWindows: {
              five_hour: { utilization: 1, resetsAt: fiveHourMax + 1, status: "rejected" },
              seven_day: { utilization: 1, resetsAt: sevenDayMax + 1, status: "rejected" },
            },
          },
        },
        readAt,
      ),
    ).toBeNull();

    // Past resetsAt and null resetsAt preserve existing behaviour
    const pastAndNull = parseClaudeRateLimitMeta(
      {
        "_claude/rateLimit": {
          unifiedWindows: {
            five_hour: { utilization: 0.8, resetsAt: readAtSec - 60, status: "allowed" },
            seven_day: { utilization: 0.1, resetsAt: null, status: "allowed" },
          },
        },
      },
      readAt,
    );
    expect(pastAndNull).toEqual({
      overageStatus: null,
      readAt,
      fiveHour: { utilization: 0.8, resetsAt: readAtSec - 60, status: "allowed" },
      sevenDay: { utilization: 0.1, resetsAt: null, status: "allowed" },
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
