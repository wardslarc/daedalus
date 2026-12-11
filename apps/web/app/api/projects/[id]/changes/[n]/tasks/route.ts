/**
 * POST /api/projects/:id/changes/:n/tasks — add a frozen CR<n>-<k> task (T6.7)
 * Session and CSRF were already checked by withAuth in server.ts.
 */
import { getServices } from "../../../../../../../src/services";
import { HttpError, jsonResponse, readJsonBody, toErrorResponse } from "../../../../../../../src/api/http";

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
    const body = await readJsonBody(req, 32 * 1024);
    const title = typeof body.title === "string" ? body.title : "";
    const description = typeof body.description === "string" ? body.description : "";
    const checkCommand = typeof body.checkCommand === "string" ? body.checkCommand : "";

    const result = await getServices().addChangeRequestTask(Number(id), Number(n), {
      title,
      description,
      checkCommand,
    });
    return jsonResponse(201, { ok: true, ...result });
  } catch (err) {
    return toErrorResponse(err);
  }
}
