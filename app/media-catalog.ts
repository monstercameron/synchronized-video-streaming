import { createHash } from "node:crypto";
import { database } from "./db";
import { getMeta } from "./media-meta";
import type { LibraryItem, MediaCompat, MediaInfo, NoteCode } from "./room-shared";
import { isYouTubeMediaId, youtubeMediaId } from "./youtube";

/** One catalog row, including the server-only file locations. */
export type MediaRecord = {
  id: string;
  relPath: string;
  kind: "file" | "hls" | "youtube";
  title: string;
  duration: number;
  width: number;
  height: number;
  container: string;
  vcodec: string;
  acodec: string;
  size: number;
  bitrate: number;
  compat: MediaCompat;
  note: string;
  faststart: boolean;
  sig: string;
  captions: { file: string; label: string; lang: string; sig?: string }[];
  poster: string | null;
  addedAt: number;
  lastWatchedAt: number;
};

type Row = Omit<MediaRecord, "relPath" | "faststart" | "captions" | "addedAt" | "lastWatchedAt"> & {
  rel_path: string; faststart: number; captions: string; added_at: number; last_watched_at: number;
};

function toRecord(row: Row): MediaRecord {
  return {
    ...row,
    relPath: row.rel_path,
    faststart: !!row.faststart,
    captions: JSON.parse(row.captions),
    addedAt: row.added_at || 0,
    lastWatchedAt: row.last_watched_at || row.added_at || 0,
  };
}

// Looked up on every request for a video file, playlist, segment or subtitle, and on every room update. The catalog only
// changes when the library is scanned, so the records are kept until then.
const records = new Map<string, MediaRecord>();
const derived = new WeakMap<MediaRecord, { stamp: number; info: MediaInfo }>();
const lastTouch = new Map<string, number>();
const touchThrottleMs = 5 * 60 * 1000;

/** Forget cached records. Called when the library is scanned or a video is removed. */
export function invalidateMedia() {
  records.clear();
}

/** Record that a video was watched or selected, throttled so streaming chunks do not spam SQLite writes. */
export function touchMediaWatched(id: string | null | undefined, now = Date.now()) {
  if (!id) return;
  const previous = lastTouch.get(id);
  if (previous !== undefined && now - previous < touchThrottleMs) return;
  lastTouch.set(id, now);
  if (lastTouch.size > 500) lastTouch.clear();
  try {
    database().prepare("UPDATE media SET last_watched_at = ? WHERE id = ?").run(now, id);
    const cached = records.get(id);
    if (cached) cached.lastWatchedAt = now;
  } catch { /* Non-fatal: staleness tracking catches up next time. */ }
}

type YouTubeRow = { id: string; youtube_id: string; title: string; duration: number; added_at: number };

function youtubeToRecord(row: YouTubeRow): MediaRecord {
  return {
    id: row.id,
    relPath: row.youtube_id,
    kind: "youtube",
    title: row.title,
    duration: row.duration || 0,
    width: 1920,
    height: 1080,
    container: "youtube",
    vcodec: "youtube",
    acodec: "youtube",
    size: 0,
    bitrate: 0,
    compat: "universal",
    note: "[]",
    faststart: true,
    sig: row.youtube_id,
    captions: [],
    poster: null,
    addedAt: row.added_at || 0,
    lastWatchedAt: row.added_at || 0,
  };
}

export function upsertYouTubeVideo(youtubeId: string, title: string, now = Date.now()): MediaRecord {
  const id = youtubeMediaId(youtubeId);
  const db = database();
  db.prepare(`
    INSERT INTO youtube_videos (id, youtube_id, title, duration, added_at) VALUES (?, ?, ?, 0, ?)
    ON CONFLICT(id) DO UPDATE SET title = CASE WHEN excluded.title != '' AND excluded.title != ('YouTube (' || youtube_id || ')') THEN excluded.title ELSE title END
  `).run(id, youtubeId, title, now);
  records.delete(id);
  const row = db.prepare("SELECT * FROM youtube_videos WHERE id = ?").get(id) as YouTubeRow;
  const record = youtubeToRecord(row);
  records.set(id, record);
  return record;
}

export function updateYouTubeDuration(mediaId: string, duration: number): boolean {
  if (!isYouTubeMediaId(mediaId) || !Number.isFinite(duration) || duration <= 0) return false;
  const existing = getMedia(mediaId);
  if (!existing || existing.kind !== "youtube") return false;
  if (Math.abs(existing.duration - duration) < 1) return false;
  database().prepare("UPDATE youtube_videos SET duration = ? WHERE id = ?").run(duration, mediaId);
  records.delete(mediaId);
  return true;
}

export function getMedia(id: string | null | undefined) {
  if (!id) return undefined;
  const known = records.get(id);
  if (known) return known;
  if (isYouTubeMediaId(id)) {
    const yt = database().prepare("SELECT * FROM youtube_videos WHERE id = ?").get(id) as YouTubeRow | undefined;
    if (!yt) return undefined;
    const record = youtubeToRecord(yt);
    if (records.size >= 200) records.clear();
    records.set(id, record);
    return record;
  }
  const row = database().prepare("SELECT * FROM media WHERE id = ?").get(id) as Row | undefined;
  if (!row) return undefined;
  const record = toRecord(row);
  if (records.size >= 200) records.clear();
  records.set(id, record);
  return record;
}

export function listMedia() {
  const rows = database().prepare("SELECT * FROM media ORDER BY title COLLATE NOCASE, rel_path").all() as Row[];
  return rows.map(toRecord);
}

/** The video a brand-new room starts with. */
export function defaultMediaId() {
  const row = database().prepare("SELECT id FROM media ORDER BY title COLLATE NOCASE, rel_path LIMIT 1").get() as { id: string } | undefined;
  return row?.id ?? null;
}

function effectiveBitrate(media: MediaRecord) {
  return media.bitrate > 0 ? media.bitrate : media.duration > 0 ? Math.round((media.size * 8) / media.duration) : 0;
}

/** The notes are stored as JSON. A row from before notes were codes holds one English sentence, which is simply dropped. */
function parseNotes(stored: string): NoteCode[] {
  try {
    const parsed = JSON.parse(stored) as unknown;
    return Array.isArray(parsed) ? parsed as NoteCode[] : [];
  } catch { return []; }
}

export function toInfo(media: MediaRecord): MediaInfo {
  const meta = getMeta(media.id);
  // The same record gives the same answer until its looked-up details change. The answer is also the very same object, which
  // lets a room's update skip comparing it with the last one it sent.
  const stamp = meta?.fetchedAt ?? 0;
  const cached = derived.get(media);
  if (cached && cached.stamp === stamp) return cached.info;
  const info = describe(media, meta);
  derived.set(media, { stamp, info });
  return info;
}

function describe(media: MediaRecord, meta: ReturnType<typeof getMeta>): MediaInfo {
  if (media.kind === "youtube") {
    return {
      id: media.id, title: media.title, metaVersion: "", duration: media.duration, kind: "youtube",
      version: media.relPath, captionsVersion: "", entry: media.relPath,
      width: media.width, height: media.height, vcodec: "youtube", acodec: "youtube", container: "youtube",
      size: 0, bitrate: 0, compat: "universal", notes: [], captions: [], hasPoster: false,
    };
  }
  return {
    id: media.id, title: meta?.title ?? media.title, metaVersion: meta ? meta.fetchedAt.toString(36) : "", duration: media.duration, kind: media.kind,
    // Only the video file itself, so adding subtitles does not make every viewer reload the video.
    version: createHash("sha1").update(media.sig.split("|")[1] ?? media.sig).digest("base64url").slice(0, 8),
    captionsVersion: createHash("sha1").update(media.captions.map(caption => `${caption.file}:${caption.sig ?? ""}`).join("|")).digest("base64url").slice(0, 8),
    entry: media.kind === "hls" ? `hls/${media.relPath.split("/").pop()}` : "file",
    width: media.width, height: media.height, vcodec: media.vcodec, acodec: media.acodec, container: media.container, size: media.size, bitrate: effectiveBitrate(media), compat: media.compat, notes: parseNotes(media.note),
    captions: media.captions.map(({ label, lang }) => ({ label, lang })),
    hasPoster: !!media.poster,
  };
}

export function toLibraryItem(media: MediaRecord): LibraryItem {
  const mbps = effectiveBitrate(media) / 1e6;
  return {
    ...toInfo(media),
    mbps: Math.round(mbps * 10) / 10, faststart: media.faststart, described: !!getMeta(media.id),
  };
}
