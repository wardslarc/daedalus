/**
 * POST /api/projects/:id/release/accept — accept a passing release at an exact head SHA (T6.8, ADR 0027)
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices } from "../../../../../../src/services";
import { HttpError, jsonResponse, readJsonBody, toErrorResponse } from "../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SHA_40_LOWER_RE = /^[0-9a-f]{40}$/;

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
    const headSha = body.headSha;
    if (typeof headSha !== "string" || !SHA_40_LOWER_RE.test(headSha)) {
      throw new HttpError(400, "headSha must be a 40-character lowercase hex commit SHA.");
    }

    const release = await getServices().acceptRelease(Number(id), { headSha });
    return jsonResponse(200, { ok: true, release });
  } catch (err) {
    return toErrorResponse(err);
  }
}
