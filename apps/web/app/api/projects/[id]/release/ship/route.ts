/**
 * GET  /api/projects/:id/release/ship — get release acceptance/ship state and profile plan (T6.8)
 * POST /api/projects/:id/release/ship — ship an accepted release by profile (T6.8, ADR 0027)
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices } from "../../../../../../src/services";
import { HttpError, jsonResponse, readJsonBody, toErrorResponse } from "../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { id } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }

    const state = await getServices().getReleaseState(Number(id));
    return jsonResponse(200, state);
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { id } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }

    let localOnly: boolean | undefined;
    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().startsWith("application/json")) {
      const body = await readJsonBody(req);
      if (body.localOnly !== undefined) {
        if (typeof body.localOnly !== "boolean") {
          throw new HttpError(400, "localOnly must be a boolean.");
        }
        localOnly = body.localOnly;
      }
    } else {
      const text = await req.text();
      if (text.trim().length > 0) {
        throw new HttpError(415, "Send JSON (content-type: application/json).");
      }
    }

    const release = await getServices().shipRelease(
      Number(id),
      localOnly !== undefined ? { localOnly } : undefined,
    );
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
