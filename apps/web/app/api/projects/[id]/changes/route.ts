/**
 * GET /api/projects/:id/changes — list change requests (T6.7)
 * POST /api/projects/:id/changes — create change request (T6.7)
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices } from "../../../../../src/services";
import { HttpError, jsonResponse, readJsonBody, toErrorResponse } from "../../../../../src/api/http";
import type { ChangeRequestSource } from "@daedalus/projects";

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
    const items = await getServices().listChangeRequests(Number(id));
    return jsonResponse(200, { changeRequests: items });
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
    const body = await readJsonBody(req, 32 * 1024);
    const title = typeof body.title === "string" ? body.title : "";
    const what = typeof body.what === "string" ? body.what : "";
    const why = typeof body.why === "string" ? body.why : undefined;
    const askedBy = typeof body.askedBy === "string" ? body.askedBy : "";
    const source = typeof body.source === "string" ? (body.source as ChangeRequestSource) : undefined;

    const created = await getServices().createChangeRequest(Number(id), {
      title,
      what,
      why,
      askedBy,
      source,
    });
    return jsonResponse(201, { ok: true, changeRequest: created });
  } catch (err) {
    return toErrorResponse(err);
  }
}
