/**
 * POST /api/projects/:id/release/visual/confirm-mock — confirm release head docs/mock.html
 * for milestones started before mock freezing existed (T6.6, ADR 0025).
 * Session and CSRF were already checked by withAuth in server.ts.
 */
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
    const confirmedBy = typeof body.confirmedBy === "string" ? body.confirmedBy : "";
    const sha256 = typeof body.sha256 === "string" ? body.sha256.trim() : "";
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new HttpError(400, "sha256 must be a 64-character lowercase hex digest.");
    }

    const approvedMock = await getServices().confirmApprovedMock(Number(id), {
      confirmedBy,
      sha256,
    });
    return jsonResponse(200, { ok: true, approvedMock });
  } catch (err) {
    return toErrorResponse(err);
  }
}
