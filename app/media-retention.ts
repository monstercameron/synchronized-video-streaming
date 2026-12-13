import { readdir, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { database } from "./db";
import { invalidateMedia, listMedia, type MediaRecord } from "./media-catalog";
import { mediaRoot, scanLibrary, subtitleExtensions } from "./media-library";
import { clearMeta } from "./media-meta";
import { usageChanged } from "./media-quota";
import { activeMediaIds, reassignMissingMedia, RoomError } from "./room-store";

const runtime = globalThis as typeof globalThis & {
  screeningMediaSweeper?: ReturnType<typeof setInterval>;
  screeningMediaSweepInit?: ReturnType<typeof setTimeout>;
};

const dayMs = 24 * 60 * 60 * 1000;
const sweepEveryMs = 30 * 60 * 1000;

export type MediaRetentionConfig = {
  /** Days since a video was added or last watched before it is considered stale. 0 disables staleness. */
  staleDays: number;
  /** Whether stale videos are automatically deleted in the background. */
  autoDelete: boolean;
};

export type StaleMediaEntry = {
  id: string;
  title: string;
  size: number;
  lastActivityAt: number;
  ageDays: number;
  inUse: boolean;
};

export type MediaRetentionSummary = MediaRetentionConfig & {
  totalVideos: number;
  staleCount: number;
  reclaimableBytes: number;
  staleVideos: StaleMediaEntry[];
};

function readSetting(key: string) {
  const row = database().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function mediaRetentionConfig(): MediaRetentionConfig {
  const rawDays = readSetting("media_stale_days") ?? process.env.MEDIA_STALE_DAYS;
  let staleDays = 14;
  if (rawDays !== undefined && rawDays !== "") {
    const parsed = Number(rawDays);
    if (Number.isFinite(parsed)) staleDays = Math.min(365, Math.max(0, Math.round(parsed)));
  }
  const rawAuto = readSetting("media_auto_delete") ?? process.env.MEDIA_AUTO_DELETE;
  const autoDelete = rawAuto === undefined || rawAuto === ""
    ? staleDays > 0
    : !["0", "false", "off", "no"].includes(rawAuto.trim().toLowerCase());
  return { staleDays, autoDelete };
}

export function setMediaRetentionConfig(next: Partial<MediaRetentionConfig>): MediaRetentionConfig {
  const db = database();
  const save = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  if (next.staleDays !== undefined && Number.isFinite(next.staleDays)) {
    save.run("media_stale_days", String(Math.min(365, Math.max(0, Math.round(next.staleDays)))));
  }
  if (next.autoDelete !== undefined) {
    save.run("media_auto_delete", next.autoDelete ? "1" : "0");
  }
  return mediaRetentionConfig();
}

/** Delete one video's files (video + sidecar subtitles + poster, or HLS folder) and its catalog/meta/progress rows. */
export async function deleteMediaFiles(media: MediaRecord) {
  const root = mediaRoot();
  const inside = (relative: string) => {
    const target = resolve(root, relative);
    // Never delete the media folder itself or anything outside it.
    if (!target.startsWith(root + sep)) throw new RoomError(400, "err.file.outside");
    return target;
  };
  if (media.kind === "hls") {
    const folder = dirname(media.relPath);
    if (!folder || folder === ".") throw new RoomError(400, "err.delete.noFolder");
    await rm(inside(folder), { recursive: true, force: true });
  } else {
    const files = new Set([media.relPath, ...media.captions.map(caption => caption.file), ...(media.poster ? [media.poster] : [])]);
    // Also remove any sibling sidecar subtitles matching this video's stem even if not yet indexed in captions.
    const relDir = dirname(media.relPath) === "." ? "" : dirname(media.relPath);
    const stemLower = basename(media.relPath, extname(media.relPath)).toLowerCase();
    const entries = await readdir(relDir ? inside(relDir) : root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!subtitleExtensions.includes(ext)) continue;
      const baseLower = entry.name.slice(0, entry.name.length - ext.length).toLowerCase();
      if (baseLower === stemLower || baseLower.startsWith(`${stemLower}.`)) {
        files.add(relDir ? join(relDir, entry.name) : entry.name);
      }
    }
    for (const file of files) await rm(inside(file), { force: true });
  }
  clearMeta(media.id);
  const db = database();
  db.prepare("DELETE FROM room_progress WHERE media_id = ?").run(media.id);
  db.prepare("DELETE FROM media WHERE id = ?").run(media.id);
  invalidateMedia();
  usageChanged();
}

/** List stale videos according to the current retention policy, marking any currently active in a live room. */
export function mediaRetentionSummary(now = Date.now()): MediaRetentionSummary {
  const config = mediaRetentionConfig();
  const items = listMedia();
  if (config.staleDays <= 0) {
    return { ...config, totalVideos: items.length, staleCount: 0, reclaimableBytes: 0, staleVideos: [] };
  }
  const cutoff = now - config.staleDays * dayMs;
  const active = activeMediaIds();
  const staleVideos: StaleMediaEntry[] = [];
  let reclaimableBytes = 0;
  for (const item of items) {
    const lastActivityAt = Math.max(item.lastWatchedAt || 0, item.addedAt || 0);
    if (!lastActivityAt || lastActivityAt >= cutoff) continue;
    const inUse = active.has(item.id);
    const ageDays = Math.max(1, Math.floor((now - lastActivityAt) / dayMs));
    staleVideos.push({ id: item.id, title: item.title, size: item.size, lastActivityAt, ageDays, inUse });
    if (!inUse) reclaimableBytes += item.size;
  }
  staleVideos.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
  return {
    ...config,
    totalVideos: items.length,
    staleCount: staleVideos.filter(video => !video.inUse).length,
    reclaimableBytes,
    staleVideos,
  };
}

let pruning: Promise<{ deleted: number; reclaimedBytes: number; titles: string[] }> | undefined;

/** Delete all stale videos that are not currently active in any live room. */
export function pruneStaleVideos(now = Date.now(), force = false) {
  pruning ??= runPrune(now, force).finally(() => { pruning = undefined; });
  return pruning;
}

async function runPrune(now: number, force: boolean) {
  const config = mediaRetentionConfig();
  if (config.staleDays <= 0 || (!force && !config.autoDelete)) {
    return { deleted: 0, reclaimedBytes: 0, titles: [] as string[] };
  }
  const cutoff = now - config.staleDays * dayMs;
  const active = activeMediaIds();
  const items = listMedia();
  let deleted = 0;
  let reclaimedBytes = 0;
  const titles: string[] = [];

  for (const item of items) {
    if (active.has(item.id)) continue;
    const lastActivityAt = Math.max(item.lastWatchedAt || 0, item.addedAt || 0);
    if (!lastActivityAt || lastActivityAt >= cutoff) continue;
    try {
      await deleteMediaFiles(item);
      deleted++;
      reclaimedBytes += item.size;
      titles.push(item.title);
    } catch (error) {
      console.error(`Failed to delete stale video "${item.title}":`, error);
    }
  }
  if (deleted > 0) {
    reassignMissingMedia();
    await scanLibrary().catch(() => {});
    console.log(`Media retention: removed ${deleted} stale video(s), reclaimed ${(reclaimedBytes / 1e6).toFixed(1)} MB`);
  }
  return { deleted, reclaimedBytes, titles };
}

/** Start the background sweeper for automatic stale video deletion (safe to call once on server boot). */
export function startMediaRetentionSweeper() {
  if (!runtime.screeningMediaSweepInit) {
    runtime.screeningMediaSweepInit = setTimeout(() => {
      void pruneStaleVideos().catch(error => console.error("Media retention sweep failed", error));
    }, 30_000);
    runtime.screeningMediaSweepInit.unref();
  }
  if (!runtime.screeningMediaSweeper) {
    runtime.screeningMediaSweeper = setInterval(() => {
      void pruneStaleVideos().catch(error => console.error("Media retention sweep failed", error));
    }, sweepEveryMs);
    runtime.screeningMediaSweeper.unref();
  }
}
