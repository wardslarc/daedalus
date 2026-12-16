/**
 * GET /api/inbox — list unread inbox items and unread count (T8.2)
 * Session and Host were already checked by server.ts before Next.js sees the request.
 */
import { getServices } from "../../../src/services";
import { jsonResponse, toErrorResponse } from "../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    const data = getServices().listInbox(false);
    return jsonResponse(200, data);
  } catch (err) {
    return toErrorResponse(err);
  }
}
