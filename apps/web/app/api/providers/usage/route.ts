/**
 * POST /api/providers/usage — update Claude weekly cap and/or Antigravity manual quota (T8.3)
 * Session and CSRF were already checked by server.ts before Next.js sees the request.
 */
import { getServices } from "../../../../src/services";
import { HttpError, jsonResponse, readJsonBody, toErrorResponse } from "../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  try {
    const body = await readJsonBody(req);
    const services = getServices();

    let hasClaudeCap = false;
    let claudeCap: number | null = null;
    if ("claudeWeeklyCapPct" in body) {
      const cap = body.claudeWeeklyCapPct;
      if (
        cap !== null &&
        (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1 || cap > 100)
      ) {
        throw new HttpError(400, "claudeWeeklyCapPct must be an integer between 1 and 100, or null.");
      }
      hasClaudeCap = true;
      claudeCap = cap;
    }

    let hasAntigravity = false;
    const antigravityInput: { percentage?: number | null; usedUp?: boolean } = {};
    if ("antigravity" in body) {
      const ag = body.antigravity;
      if (!ag || typeof ag !== "object" || Array.isArray(ag)) {
        throw new HttpError(400, "antigravity must be an object.");
      }
      const agObj = ag as Record<string, unknown>;
      if ("percentage" in agObj) {
        const pct = agObj.percentage;
        if (
          pct !== null &&
          (typeof pct !== "number" || !Number.isInteger(pct) || pct < 0 || pct > 100)
        ) {
          throw new HttpError(
            400,
            "antigravity.percentage must be an integer between 0 and 100, or null.",
          );
        }
        antigravityInput.percentage = pct;
      }
      if ("usedUp" in agObj) {
        if (typeof agObj.usedUp !== "boolean") {
          throw new HttpError(400, "antigravity.usedUp must be a boolean.");
        }
        antigravityInput.usedUp = agObj.usedUp;
      }
      hasAntigravity = true;
    }

    if (hasClaudeCap || hasAntigravity) {
      services.db.transaction(() => {
        if (hasClaudeCap) {
          services.setClaudeWeeklyCap(claudeCap);
        }
        if (hasAntigravity) {
          services.setAntigravityManualUsage(antigravityInput);
        }
      });
    }

    const updated = await services.getProvidersAndUsage();
    return jsonResponse(200, updated);
  } catch (err) {
    return toErrorResponse(err);
  }
}
