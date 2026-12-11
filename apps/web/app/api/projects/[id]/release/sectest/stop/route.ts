/**
 * POST /api/projects/:id/release/sectest/stop — stop an active security test run (T6.9b, ADR 0028).
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices } from "../../../../../../../src/services";
import { HttpError, jsonResponse, toErrorResponse } from "../../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { id } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }
    const run = await getServices().stopSecurityTest(Number(id));
    return jsonResponse(200, { ok: true, run });
  } catch (err) {
    return toErrorResponse(err);
  }
}
