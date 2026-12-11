/**
 * POST /api/projects/:id/release/visual/run — trigger visual diff ("Run again") inside active UAT session (T6.6).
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

    const result = await getServices().startVisualRun(Number(id));
    return jsonResponse(202, { ok: true, ...result });
  } catch (err) {
    return toErrorResponse(err);
  }
}
