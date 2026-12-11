/**
 * POST /api/projects/:id/release/ship/retry — retry a failed remote push without re-merging (T6.8, ADR 0027)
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

    const release = await getServices().retryPush(Number(id));
    if (release.status === "push-failed") {
      return jsonResponse(502, {
        ok: false,
        error: release.error || "Push to remote failed.",
        release,
      });
    }
    return jsonResponse(200, { ok: true, release });
  } catch (err) {
    return toErrorResponse(err);
  }
}
