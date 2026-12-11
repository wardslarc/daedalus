/**
 * GET /api/projects/:id/release/visual/files/:name — serve visual diff PNGs (T6.6, ADR 0025).
 * Security-sensitive: validates id, delegates strict path/symlink/PNG checks to resolveVisualFilePath,
 * and serves with image/png + X-Content-Type-Options: nosniff.
 */
import { closeSync, constants, createReadStream, fstatSync, openSync, readSync } from "node:fs";
import { Readable } from "node:stream";
import { getServices } from "../../../../../../../../src/services";
import { HttpError, toErrorResponse } from "../../../../../../../../src/api/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_VISUAL_PNG_BYTES = 20 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string; name?: string[] }> },
): Promise<Response> {
  try {
    const { id, name: nameParts } = await ctx.params;
    if (!/^[1-9]\d{0,9}$/.test(id)) {
      throw new HttpError(400, "Project id must be a positive whole number.");
    }

    const { path, contentType } = getServices().resolveVisualFilePath(
      Number(id),
      nameParts ?? [],
    );

    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if (code === "ELOOP") {
        throw new HttpError(403, "Visual file must not be a symlink.");
      }
      if (code === "ENOENT") {
        throw new HttpError(404, "Visual file not found.");
      }
      throw err;
    }

    let stat: ReturnType<typeof fstatSync>;
    try {
      stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw new HttpError(403, "Visual file must be a regular file.");
      }
      if (stat.size <= 0 || stat.size > MAX_VISUAL_PNG_BYTES) {
        throw new HttpError(400, "Visual PNG file size out of range.");
      }
      const header = Buffer.alloc(PNG_MAGIC.length);
      const bytesRead = readSync(fd, header, 0, PNG_MAGIC.length, 0);
      if (bytesRead < PNG_MAGIC.length || !header.equals(PNG_MAGIC)) {
        throw new HttpError(400, "Visual file is not a valid PNG.");
      }
    } catch (err) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
      throw err;
    }

    const nodeStream = createReadStream(null as unknown as string, {
      fd,
      start: 0,
      autoClose: true,
    });
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

    const headers = new Headers();
    headers.set("content-type", contentType);
    headers.set("content-length", String(stat.size));
    headers.set("x-content-type-options", "nosniff");
    headers.set("cache-control", "private, no-cache, no-store");

    return new Response(webStream, {
      status: 200,
      headers,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
