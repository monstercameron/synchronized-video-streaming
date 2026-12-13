import { Failure } from "./i18n";
import type { ApiError, MessageKey } from "./i18n/core";

/** Stream a single file with an HTTP PUT and report upload percentage as bytes leave the browser. */
export function putFile<T = unknown>(url: string, file: File, onProgress: (percent: number) => void) {
  return new Promise<T | null>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", url);
    request.upload.onprogress = event => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    request.onload = () => {
      if (request.status < 300) {
        try { return resolve(request.responseText ? JSON.parse(request.responseText) as T : null); }
        catch { return resolve(null); }
      }
      let payload: ApiError | null = null;
      try { payload = JSON.parse(request.responseText) as ApiError; } catch { /* Not a JSON answer: use a status-specific fallback. */ }
      const fallback: MessageKey = request.status === 413 ? "err.upload.tooLarge"
        : request.status === 507 ? "err.upload.ranOut"
        : request.status === 408 || request.status === 504 ? "upload.err.timeout"
        : "upload.err.failed";
      reject(new Failure(payload, fallback));
    };
    request.ontimeout = () => reject(new Failure(null, "upload.err.timeout"));
    request.onabort = () => reject(new Failure(null, "upload.err.dropped"));
    request.onerror = () => reject(new Failure(null, "upload.err.dropped"));
    request.send(file);
  });
}
