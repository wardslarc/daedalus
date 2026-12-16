/**
 * POST /api/inbox/:id/read — mark an inbox item read (T8.2)
 * Session and CSRF were already checked by server.ts before Next.js sees the request.
 */
import { getServices } from "../../../../../src/services";
import { HttpError, jsonResponse, toErrorResponse } from "../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const { id } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Inbox item id must be a positive whole number.");
    }
    const item = getServices().markInboxRead(Number(id));
    return jsonResponse(200, { item });
  } catch (err) {
    return toErrorResponse(err);
  }
}
