import type { NextRequest } from "next/server";
import { assertAdmin, usingDefaultPassword } from "../../admin-auth";
import { getMedia, listMedia, toLibraryItem } from "../../media-catalog";
import { imageExtensions, scanLibrary, subtitleExtensions, videoExtensions } from "../../media-library";
import { storage } from "../../media-quota";
import { deleteMediaFiles, mediaRetentionSummary, pruneStaleVideos, setMediaRetentionConfig } from "../../media-retention";
import { noStore, readBody, roomResponse } from "../../room-http";
import { closeAllRooms, closeRoom, kickMember, listRooms, pruneStaleRooms, RoomError, roomRetentionConfig, setRoomRetentionConfig, transferHost } from "../../room-store";
import { isOpen, lockEnabled, setOpen } from "../../site-lock";

export const runtime = "nodejs";

async function state() {
  return {
    open: isOpen(),
    lockEnabled: lockEnabled(),
    defaultPassword: usingDefaultPassword(),
    rooms: listRooms(),
    roomRetention: roomRetentionConfig(),
    mediaRetention: mediaRetentionSummary(),
    storage: await storage(),
    videos: listMedia().map(toLibraryItem),
    maxUploadBytes: Number(process.env.MAX_UPLOAD_GB ?? 20) * 1024 ** 3,
    allowedUploads: [...videoExtensions, ...subtitleExtensions, ...imageExtensions],
  };
}

/** The management page's view: whether the site is open, every room, and retention/storage state. Admin only. */
export async function GET(request: NextRequest) {
  try {
    assertAdmin(request);
    return Response.json(await state(), { headers: noStore });
  } catch (error) {
    return roomResponse(error);
  }
}

/**
 * Admin actions:
 * - { type: "open" | "lock" | "closeAll" | "pruneRooms" | "pruneMedia" }
 * - { type: "closeRoom", roomId }
 * - { type: "kick" | "transferHost", roomId, memberId }
 * - { type: "setRetention", staleDays?, autoDelete?, emptyHours?, idleHours? }
 */
export async function POST(request: NextRequest) {
  try {
    const body = await readBody(request);
    assertAdmin(request);
    const roomId = typeof body.roomId === "string" ? body.roomId : "";
    const memberId = typeof body.memberId === "string" ? body.memberId : "";
    const mediaId = typeof body.mediaId === "string" ? body.mediaId : "";
    if (body.type === "open") setOpen(true);
    else if (body.type === "lock") setOpen(false);
    else if (body.type === "closeAll") closeAllRooms();
    else if (body.type === "closeRoom" && roomId) closeRoom(roomId);
    else if (body.type === "kick" && roomId && memberId) kickMember(roomId, memberId);
    else if (body.type === "transferHost" && roomId && memberId) transferHost(roomId, memberId);
    else if (body.type === "pruneRooms") pruneStaleRooms();
    else if (body.type === "pruneMedia") await pruneStaleVideos(Date.now(), true);
    else if (body.type === "rescanMedia") await scanLibrary();
    else if (body.type === "deleteMedia" && mediaId) {
      const media = getMedia(mediaId);
      if (!media) throw new RoomError(404, "err.media.notInLibrary");
      await deleteMediaFiles(media);
      await scanLibrary();
    }
    else if (body.type === "setRetention") {
      if (typeof body.staleDays === "number" || typeof body.autoDelete === "boolean") {
        setMediaRetentionConfig({
          ...(typeof body.staleDays === "number" ? { staleDays: body.staleDays } : {}),
          ...(typeof body.autoDelete === "boolean" ? { autoDelete: body.autoDelete } : {}),
        });
      }
      if (typeof body.emptyHours === "number" || typeof body.idleHours === "number") {
        setRoomRetentionConfig({
          ...(typeof body.emptyHours === "number" ? { emptyHours: body.emptyHours } : {}),
          ...(typeof body.idleHours === "number" ? { idleHours: body.idleHours } : {}),
        });
      }
    } else throw new RoomError(400, "err.action.invalid");
    return Response.json(await state(), { headers: noStore });
  } catch (error) {
    return roomResponse(error);
  }
}
