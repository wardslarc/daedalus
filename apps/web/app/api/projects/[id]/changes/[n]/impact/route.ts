/**
 * POST /api/projects/:id/changes/:n/impact — start read-only Claude impact analysis (T6.7)
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices } from "../../../../../../../src/services";
import { HttpError, jsonResponse, toErrorResponse } from "../../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string; n: string }> },
): Promise<Response> {
  try {
    const { id, n } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }
    if (!/^[1-9]\d{0,9}$/.test(n)) {
      throw new HttpError(400, "Change request number must be a positive whole number.");
    }
    const result = await getServices().startImpactRun(Number(id), Number(n));
    return jsonResponse(202, { ok: true, ...result });
  } catch (err) {
    return toErrorResponse(err);
  }
}
