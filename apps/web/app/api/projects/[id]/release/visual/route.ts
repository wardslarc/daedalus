/**
 * GET /api/projects/:id/release/visual — get visual diff state for the active release (T6.6, ADR 0025).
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

    const visual = await getServices().getVisualState(Number(id));
    return jsonResponse(200, { ok: true, visual });
  } catch (err) {
    return toErrorResponse(err);
  }
}
