/**
 * GET /api/search — workspace quick-switcher index across projects, tasks, and docs (T7.3)
 * Session and Host were already checked by server.ts before Next.js sees the request.
 */
import { getServices } from "../../../src/services";
import { HttpError, jsonResponse, toErrorResponse } from "../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  try {
    const url = new URL(req.url);
    const rawProjectId = url.searchParams.get("projectId");
    let projectId: number | undefined;
    if (rawProjectId !== null && rawProjectId.length > 0) {
      if (!/^[1-9]\d{0,9}$/.test(rawProjectId)) {
        throw new HttpError(400, "projectId must be a positive whole number.");
      }
      projectId = Number(rawProjectId);
    }
    const index = await getServices().searchWorkspace(projectId);
    return jsonResponse(200, index);
  } catch (err) {
    return toErrorResponse(err);
  }
}
