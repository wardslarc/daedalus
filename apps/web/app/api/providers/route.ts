/**
 * GET /api/providers — provider versions, permission status, roles, profiles, and usage/quota (T8.3)
 * Session and Host were already checked by server.ts before Next.js sees the request.
 */
import { getServices } from "../../../src/services";
import { jsonResponse, toErrorResponse } from "../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    const data = await getServices().getProvidersAndUsage();
    return jsonResponse(200, data);
  } catch (err) {
    return toErrorResponse(err);
  }
}
