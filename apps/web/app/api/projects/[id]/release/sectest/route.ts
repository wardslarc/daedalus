/**
 * GET /api/projects/:id/release/sectest — security test preview (budgets, providers),
 * latest run status, and reproduced findings (T6.9b, ADR 0028).
 */
import { getServices } from "../../../../../../src/services";
import { HttpError, jsonResponse, toErrorResponse } from "../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { id } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }
    const state = await getServices().getSecurityTestState(Number(id));
    return jsonResponse(200, { ok: true, ...state });
  } catch (err) {
    return toErrorResponse(err);
  }
}
