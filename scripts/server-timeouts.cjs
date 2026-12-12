"use strict";
// Preloaded before `next start` (`node -r ./scripts/server-timeouts.cjs ...`).
//
// Next.js calls `http.createServer()` without overriding Node's default 5-minute `requestTimeout`.
// Multi-gigabyte video uploads over a home uplink routinely take longer than 5 minutes, causing Node
// to abort the stream with 408 Request Timeout and discard the upload.
//
// Override the defaults on every HTTP(S) server created in this process:
//   REQUEST_TIMEOUT_MS    default 0 (disabled; Nginx enforces client_body_timeout / proxy_read_timeout)
//   HEADERS_TIMEOUT_MS    default 60000 (60s slowloris protection)
//   KEEP_ALIVE_TIMEOUT_MS default 5000 (stays above Nginx's keepalive_timeout 4s)

const http = require("node:http");
const https = require("node:https");

function parseMs(raw, fallback) {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

const requestTimeout = parseMs(process.env.REQUEST_TIMEOUT_MS, 0);
const rawHeadersTimeout = parseMs(process.env.HEADERS_TIMEOUT_MS, 60_000);
// Node throws ERR_OUT_OF_RANGE if headersTimeout > requestTimeout when requestTimeout > 0.
const headersTimeout = requestTimeout > 0 ? Math.min(rawHeadersTimeout, requestTimeout) : rawHeadersTimeout;
const keepAliveTimeout = parseMs(process.env.KEEP_ALIVE_TIMEOUT_MS, 5_000);

function wrapCreateServer(mod) {
  const original = mod.createServer;
  if (typeof original !== "function") return;
  mod.createServer = function createServerWithTimeouts(options, requestListener) {
    const defaults = { requestTimeout, headersTimeout, keepAliveTimeout };
    let server;
    if (typeof options === "function" || options === undefined) {
      server = original.call(this, defaults, options);
    } else if (options && typeof options === "object") {
      server = original.call(this, { ...defaults, ...options }, requestListener);
    } else {
      server = original.apply(this, arguments);
    }
    if (server && typeof server === "object") {
      const hasCustom = options && typeof options === "object";
      if (!hasCustom || options.requestTimeout === undefined) server.requestTimeout = requestTimeout;
      if (!hasCustom || options.headersTimeout === undefined) server.headersTimeout = headersTimeout;
      if (!hasCustom || options.keepAliveTimeout === undefined) server.keepAliveTimeout = keepAliveTimeout;
    }
    return server;
  };
}

wrapCreateServer(http);
wrapCreateServer(https);
