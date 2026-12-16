/**
 * GET /api/projects/:id/docs — project docs index, backlinks, graph, and warnings (T7.2)
 * Session and Host were already checked by server.ts before Next.js sees the request.
 */
import { getServices } from "../../../../../src/services";
import { HttpError, jsonResponse, toErrorResponse } from "../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const { id } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }
    const url = new URL(req.url);
    const rawTask = url.searchParams.get("task");
    let taskCode: string | undefined;
    if (rawTask !== null) {
      const trimmed = rawTask.trim();
      // eslint-disable-next-line no-control-regex
      if (trimmed.length > 64 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        throw new HttpError(400, "Invalid task parameter.");
      }
      if (trimmed.length > 0) {
        taskCode = trimmed;
      }
    }
    const data = await getServices().getProjectDocs(Number(id), taskCode);
    return jsonResponse(200, data);
  } catch (err) {
    return toErrorResponse(err);
  }
}
