/**
 * POST /api/projects/:id/release/visual/screens — save owner-typed fallback screen list (T6.6, ADR 0025).
 * Refused (409) when the frozen mock defines data-screen markers.
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices, type Services } from "../../../../../../../src/services";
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

    const body = await readJsonBody(req, 64 * 1024);
    if (!Array.isArray(body.screens)) {
      throw new HttpError(400, "screens must be an array.");
    }

    const screens = await getServices().setVisualScreenList(
      Number(id),
      body.screens as Parameters<Services["setVisualScreenList"]>[1],
    );
    return jsonResponse(200, { ok: true, screens });
  } catch (err) {
    return toErrorResponse(err);
  }
}
