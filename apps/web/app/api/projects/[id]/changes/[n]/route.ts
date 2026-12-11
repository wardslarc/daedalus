/**
 * GET /api/projects/:id/changes/:n — get change request CR-<n> (T6.7)
 */
import { getServices } from "../../../../../../src/services";
import { HttpError, jsonResponse, toErrorResponse } from "../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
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
    const item = await getServices().getChangeRequest(Number(id), Number(n));
    return jsonResponse(200, { changeRequest: item });
  } catch (err) {
    return toErrorResponse(err);
  }
}
