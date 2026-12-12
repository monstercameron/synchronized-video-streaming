import { readdir, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mediaRoot } from "./media-library";

/**
 * A cap on the total size of the media folder, because the server has little disk. Everything in the folder counts
 * (videos, adaptive folders, subtitles, posters). Set MEDIA_QUOTA_GB to change it; the default is 4.
 */
export const quotaBytes = () => {
  const gigabytes = Number(process.env.MEDIA_QUOTA_GB ?? 4);
  return Math.max(0, Number.isFinite(gigabytes) ? gigabytes : 4) * 1e9; // Decimal gigabytes, the same unit the screen shows.
};

/**
 * Safety margin kept free on the host filesystem so uploads never fill the disk to 100% (which breaks SQLite, Nginx
 * and Docker). Set MEDIA_DISK_RESERVE_MB to change it; the default is 512 MiB.
 */
export const diskReserveBytes = () => {
  const megabytes = Number(process.env.MEDIA_DISK_RESERVE_MB ?? 512);
  return Math.max(0, Number.isFinite(megabytes) ? megabytes : 512) * 1024 * 1024;
};

/** Available bytes on the filesystem that holds the media folder (blocks available to unprivileged users). */
export async function diskAvailableBytes(): Promise<number | undefined> {
  let target = mediaRoot();
  for (let step = 0; step < 8; step++) {
    try {
      const info = await statfs(target);
      const avail = Number(info.bavail) * Number(info.bsize);
      return Number.isFinite(avail) ? Math.max(0, avail) : undefined;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const parent = dirname(target);
      if (code === "ENOENT" && parent !== target) {
        target = parent;
        continue;
      }
      return undefined;
    }
  }
  return undefined;
}

async function folderSize(dir: string, skip: (name: string) => boolean): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (skip(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await folderSize(path, () => false);
    else if (entry.isFile()) total += (await stat(path).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

let cached: { at: number; bytes: number } | undefined;

/** Bytes used by finished files in the media folder. Cheap to call often: the answer is reused for a few seconds. */
export async function usedBytes(fresh = false) {
  if (!fresh && cached && Date.now() - cached.at < 5000) return cached.bytes;
  // Uploads in progress live in ".incoming" and are counted through their reservation instead, not twice.
  const bytes = await folderSize(mediaRoot(), name => name === ".incoming");
  cached = { at: Date.now(), bytes };
  return bytes;
}

export function usageChanged() {
  cached = undefined;
}

type Reservation = { reserved: number; written: number };

// Space promised to uploads that are still arriving, so two at once cannot both squeeze into the last gigabyte.
const reservations = new Map<symbol, Reservation>();
const reserved = () => {
  let sum = 0;
  for (const item of reservations.values()) sum += item.reserved;
  return sum;
};
// Remaining bytes not yet written to disk (already-written bytes are already reflected in the OS statfs count).
const unwrittenReserved = () => {
  let sum = 0;
  for (const item of reservations.values()) sum += Math.max(0, item.reserved - item.written);
  return sum;
};

function computeFree(used: number, diskAvail: number | undefined) {
  const quota = quotaBytes();
  const pending = reserved();
  const quotaFree = Math.max(0, quota - used - pending);
  const diskFree = diskAvail === undefined ? undefined : Math.max(0, diskAvail - diskReserveBytes() - unwrittenReserved());
  const free = diskFree === undefined ? quotaFree : Math.min(quotaFree, diskFree);
  return { used, quota, pending, free };
}

export async function storage() {
  const [used, diskAvail] = await Promise.all([usedBytes(), diskAvailableBytes()]);
  return computeFree(used, diskAvail);
}

/**
 * Claim room for an upload. `declared` is the size the browser announced (0 if unknown). The returned handle's `grow`
 * records bytes as they arrive and returns false once the folder would pass its cap or host disk headroom; `release`
 * must always be called at the end.
 */
export async function reserveSpace(declared: number) {
  const [used, diskAvail] = await Promise.all([usedBytes(), diskAvailableBytes()]);
  // Everything after the await is synchronous, so two uploads cannot both see the same free space.
  const { free } = computeFree(used, diskAvail);
  if (declared > free) return { ok: false as const, free };
  const id = Symbol("upload");
  const entry: Reservation = { reserved: declared, written: 0 };
  reservations.set(id, entry);
  return {
    ok: true as const,
    free,
    grow(bytes: number) {
      entry.written += bytes;
      // Past what was announced, the extra still has to fit.
      entry.reserved = Math.max(declared, entry.written);
      return entry.written <= free;
    },
    release() {
      reservations.delete(id);
      usageChanged();
    },
  };
}
