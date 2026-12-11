/**
 * POST /api/projects/:id/release/visual/results/:resultId/reject — reject a visual difference (T6.6, ADR 0025).
 * Requires runId and currentSha256; mismatch -> 409.
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices } from "../../../../../../../../../src/services";
import { HttpError, jsonResponse, readJsonBody, toErrorResponse } from "../../../../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string; resultId: string }> },
): Promise<Response> {
  try {
    const { id, resultId } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }
    if (!/^[1-9]\d{0,9}$/.test(resultId)) {
      throw new HttpError(400, "Result id must be a positive whole number.");
    }

    const body = await readJsonBody(req);
    const runId = body.runId;
    if (typeof runId !== "number" || !Number.isInteger(runId) || runId < 1) {
      throw new HttpError(400, "runId must be a positive whole number.");
    }
    const currentSha256 = typeof body.currentSha256 === "string" ? body.currentSha256 : "";
    if (!currentSha256.trim()) {
      throw new HttpError(400, "currentSha256 is required.");
    }
    const note = typeof body.note === "string" ? body.note : undefined;
    const checkCommand = typeof body.checkCommand === "string" ? body.checkCommand : undefined;
    const decidedBy = typeof body.decidedBy === "string" ? body.decidedBy : undefined;

    const res = await getServices().rejectVisualResult(Number(id), Number(resultId), {
      runId,
      currentSha256,
      note,
      checkCommand,
      decidedBy,
    });
    return jsonResponse(200, { ok: true, ...res });
  } catch (err) {
    return toErrorResponse(err);
  }
}
