/**
 * POST /api/projects/:id/changes/:n/decide — decide CR-<n> once (T6.7)
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices } from "../../../../../../../src/services";
import { HttpError, jsonResponse, readJsonBody, toErrorResponse } from "../../../../../../../src/api/http";
import type { ChangeRequestDecision } from "@daedalus/projects";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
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
    const body = await readJsonBody(req);
    const decision = (typeof body.decision === "string" ? body.decision : "") as ChangeRequestDecision;
    const reason = typeof body.reason === "string" ? body.reason : undefined;
    const clientApprovedBy =
      typeof body.clientApprovedBy === "string" ? body.clientApprovedBy : undefined;
    const clientApprovedOn =
      typeof body.clientApprovedOn === "string" ? body.clientApprovedOn : undefined;

    const updated = await getServices().decideChangeRequest(Number(id), Number(n), {
      decision,
      reason,
      clientApprovedBy,
      clientApprovedOn,
    });
    return jsonResponse(200, { ok: true, changeRequest: updated });
  } catch (err) {
    return toErrorResponse(err);
  }
}
