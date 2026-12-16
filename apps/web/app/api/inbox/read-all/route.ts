/**
 * POST /api/inbox/read-all — mark all inbox items read (T8.2)
 * Session and CSRF were already checked by server.ts before Next.js sees the request.
 */
import { getServices } from "../../../../src/services";
import { jsonResponse, toErrorResponse } from "../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(): Promise<Response> {
  try {
    const result = getServices().markAllInboxRead();
    return jsonResponse(200, result);
  } catch (err) {
    return toErrorResponse(err);
  }
}
