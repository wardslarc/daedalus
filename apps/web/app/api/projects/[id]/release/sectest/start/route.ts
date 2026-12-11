/**
 * POST /api/projects/:id/release/sectest/start — start a security test run (T6.9b, ADR 0028).
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import type { SectestBudgets } from "@daedalus/db";
import { getServices } from "../../../../../../../src/services";
import { HttpError, jsonResponse, readJsonBody, toErrorResponse } from "../../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { id } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }

    const body = await readJsonBody(req);
    const budgets: Partial<SectestBudgets> = {};
    if (body.maxRequests !== undefined) {
      if (typeof body.maxRequests !== "number") {
        throw new HttpError(400, "maxRequests must be a number.");
      }
      budgets.maxRequests = body.maxRequests;
    }
    if (body.maxSeconds !== undefined) {
      if (typeof body.maxSeconds !== "number") {
        throw new HttpError(400, "maxSeconds must be a number.");
      }
      budgets.maxSeconds = body.maxSeconds;
    }
    if (body.maxBytes !== undefined) {
      if (typeof body.maxBytes !== "number") {
        throw new HttpError(400, "maxBytes must be a number.");
      }
      budgets.maxBytes = body.maxBytes;
    }

    const run = await getServices().startSecurityTest(
      Number(id),
      Object.keys(budgets).length > 0 ? budgets : undefined,
    );
    return jsonResponse(202, { ok: true, run });
  } catch (err) {
    return toErrorResponse(err);
  }
}
