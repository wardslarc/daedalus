/**
 * POST /api/projects/:id/release/findings/:findingId/change-request — create CR from finding (T6.7)
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices } from "../../../../../../../../src/services";
import { HttpError, jsonResponse, readJsonBody, toErrorResponse } from "../../../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string; findingId: string }> },
): Promise<Response> {
  try {
    const { id, findingId } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }
    if (!/^[1-9]\d{0,9}$/.test(findingId)) {
      throw new HttpError(400, "Finding id must be a positive whole number.");
    }

    let askedBy: string | undefined;
    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().startsWith("application/json")) {
      const body = await readJsonBody(req);
      if (typeof body.askedBy === "string") {
        askedBy = body.askedBy;
      }
    }

    const result = await getServices().createChangeRequestFromFinding(
      Number(id),
      Number(findingId),
      askedBy ? { askedBy } : undefined,
    );
    return jsonResponse(201, { ok: true, ...result });
  } catch (err) {
    return toErrorResponse(err);
  }
}
