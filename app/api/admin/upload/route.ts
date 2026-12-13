import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import type { NextRequest } from "next/server";
import { assertAdmin } from "../../../admin-auth";
import { formatSize } from "../../../media-format";
import { imageExtensions, mediaRoot, scanLibrary, subtitleExtensions, videoExtensions } from "../../../media-library";
import { reserveSpace, storage, usageChanged } from "../../../media-quota";
import { assertSameOrigin, noStore, roomResponse } from "../../../room-http";
import { RoomError } from "../../../room-store";

export const runtime = "nodejs";

const allowed = [...videoExtensions, ...subtitleExtensions, ...imageExtensions];

function cleanName(raw: string) {
  return basename(raw.replace(/\\/g, "/"))
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/^[.\s]+|[\s.]+$/g, "")
    .slice(0, 180);
}

async function freeName(dir: string, name: string) {
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let copy = 1; copy < 100; copy++) {
    const candidate = copy === 1 ? name : `${stem} (${copy})${extension}`;
    if (!(await stat(join(dir, candidate)).catch(() => undefined))) return candidate;
  }
  throw new RoomError(409, "err.upload.nameTaken");
}

class TooLarge extends Error {}
class OutOfSpace extends Error {}

async function drain(request: Request, limit = 16 * 1024 * 1024) {
  if (!request.body || request.bodyUsed || request.body.locked) return;
  const reader = request.body.getReader();
  const deadline = Date.now() + 5000;
  let seen = 0;
  try {
    while (seen < limit && Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) return;
      seen += value.length;
    }
  } catch { /* The client went away. */ }
  finally { await reader.cancel().catch(() => {}); }
}

/**
 * Direct admin upload from /admin without needing to open a room first.
 * Streams raw file bytes straight to disk: PUT /api/admin/upload?name=Movie.mp4
 */
export async function PUT(request: NextRequest) {
  let partial: string | undefined;
  let space: Awaited<ReturnType<typeof reserveSpace>> | undefined;
  try {
    assertSameOrigin(request);
    assertAdmin(request);

    const name = cleanName(request.nextUrl.searchParams.get("name") ?? "");
    if (!name || !allowed.includes(extname(name).toLowerCase())) {
      throw new RoomError(415, "err.upload.types", { types: allowed.join(", ") });
    }
    if (!request.body) throw new RoomError(400, "err.upload.empty");

    const limit = Number(process.env.MAX_UPLOAD_GB ?? 20) * 1024 ** 3;
    const declaredSize = Number(request.headers.get("content-length")) || 0;
    if (declaredSize > limit) throw new TooLarge();

    space = await reserveSpace(declaredSize);
    if (!space.ok) {
      throw new RoomError(507, "err.upload.noSpace", { size: formatSize(declaredSize), free: formatSize(space.free) });
    }
    const root = mediaRoot();
    await mkdir(join(root, ".incoming"), { recursive: true });
    partial = join(root, ".incoming", `${randomBytes(8).toString("hex")}.part`);
    let received = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (space?.ok && !space.grow(chunk.length)) done(new OutOfSpace());
        else if (received > limit) done(new TooLarge());
        else done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(request.body as unknown as NodeReadableStream), counter, createWriteStream(partial, { flags: "wx" }));
    if (!received) throw new RoomError(400, "err.upload.empty");

    const finalName = await freeName(root, name);
    await rename(partial, join(/* turbopackIgnore: true */ root, finalName));
    partial = undefined;
    usageChanged();
    const scan = await scanLibrary();
    return Response.json({ name: basename(finalName), errors: scan.errors, storage: await storage() }, { status: 201, headers: noStore });
  } catch (error) {
    if (partial) await rm(partial, { force: true }).catch(() => {});
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (error instanceof OutOfSpace || code === "ENOSPC" || code === "EDQUOT") {
      error = new RoomError(507, "err.upload.ranOut");
    } else if (code === "ECONNRESET" || code === "ERR_STREAM_PREMATURE_CLOSE" || (error instanceof Error && error.name === "AbortError")) {
      error = new RoomError(408, "upload.err.dropped");
    }
    if (!partial && !request.bodyUsed) await drain(request);
    return roomResponse(error instanceof TooLarge ? new RoomError(413, "err.upload.tooLarge") : error);
  } finally {
    space?.ok && space.release();
  }
}
