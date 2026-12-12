const ytVideoIdPattern = /^[A-Za-z0-9_-]{11}$/;
const ytMediaIdPattern = /^yt_[A-Za-z0-9_-]{11}$/;

/** Extract an 11-character YouTube video ID from any standard YouTube URL or a bare ID. */
export function extractYouTubeId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ytVideoIdPattern.test(trimmed)) return trimmed;

  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate) && /(?:youtube\.com|youtu\.be)\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^(?:www\.|m\.|music\.)/, "");
  let id: string | null = null;
  if (host === "youtu.be") {
    id = url.pathname.split("/").filter(Boolean)[0] ?? null;
  } else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments[0] === "watch" || !segments.length) {
      id = url.searchParams.get("v");
    } else if (["embed", "shorts", "live", "v"].includes(segments[0]) && segments[1]) {
      id = segments[1];
    } else {
      id = url.searchParams.get("v");
    }
  }
  return id && ytVideoIdPattern.test(id) ? id : null;
}

export function youtubeMediaId(videoId: string): string {
  return `yt_${videoId}`;
}

export function isYouTubeMediaId(value: unknown): value is string {
  return typeof value === "string" && ytMediaIdPattern.test(value);
}

export function youtubeIdFromMediaId(mediaId: string): string | null {
  return isYouTubeMediaId(mediaId) ? mediaId.slice(3) : null;
}

/** Look up a YouTube video's public title via oEmbed (best effort, 3s timeout). */
export async function fetchYouTubeTitle(videoId: string): Promise<string> {
  const fallback = `YouTube (${videoId})`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
    const response = await fetch(endpoint, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!response.ok) return fallback;
    const data = await response.json() as { title?: unknown };
    const title = typeof data.title === "string" ? data.title.trim().slice(0, 140) : "";
    return title || fallback;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}
