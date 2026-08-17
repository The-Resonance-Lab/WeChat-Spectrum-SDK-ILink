# Embedded upstream: `wechat-ilink-client`

`src/ilink/` is a vendored copy of [`wechat-ilink-client`](https://github.com/photon-hq/wechat-ilink-client),
bundled into this package's build rather than taken as an npm dependency.

- **Pinned commit:** `71ed22fd7d417f89bb56791f1fdb7f97bf3cdcc9`
  (The-Resonance-Lab fork `main`, 2026-07-03 — includes the monitor abort-listener
  fix that npm `wechat-ilink-client@0.1.0` is missing).
- **Why embedded, not a dependency:** the published npm `0.1.0` is stale and owned
  by a third party, and the consuming app (`emo.studio`) vendors this SDK as a
  `file:` dependency built with no registry token — a transitive git/npm dependency
  would break that flow.

## Local patches

Both patches are behavior-preserving for the happy path and are candidates for
upstream PRs. When upstream ships them, drop the embed and switch to an npm
dependency.

### P1 — checked sends (`src/ilink/api/client.ts`)

Upstream `sendMessage`/`sendTyping` return `Promise<void>` and discard the
response body, so a server rejection signalled as `ret != 0` **inside an HTTP 200
body** is invisible and reported as a successful send. Patched to parse the body
and throw `IlinkApiError` on a non-zero `ret` **or `errcode`** (an `errcode`
rejection — including session-expiry `-14` — was otherwise reported as success);
the methods now return the parsed `SendMessageResp`/`SendTypingResp`. An empty
200 body remains treated as success (the backend's success-body shape is
unobserved here).

### P2 — typed long-poll timeout (`src/ilink/api/client.ts`, `src/ilink/monitor.ts`)

Upstream `getUpdates` swallows a client-side `AbortError` (the long-poll timeout)
into a synthetic `{ ret: 0, msgs: [] }` success. That masks a black-holed server
as a healthy poll, defeating any liveness signal derived from poll success.
Patched to throw a typed `LongPollTimeoutError` instead; the caller decides
whether an abort means "idle, no news" (advance nothing, keep polling) or "server
never answered" (feed staleness detection). `monitor.ts` treats it as a benign
empty poll so the embedded `WeChatClient` keeps its original semantics.

### P3 — drop the manual Content-Length header (`src/ilink/api/client.ts`)

Upstream `buildHeaders` set `Content-Length` manually. Node's bundled `undici`
rejects a caller-set Content-Length on `fetch` with
`UND_ERR_INVALID_ARG: invalid content-length header`, which fails **every**
request. `fetch` computes Content-Length from the body itself, so the header is
removed.

### P4 — abortable, size-capped media download (`src/ilink/cdn/cdn-download.ts`, `src/ilink/media/download.ts`)

Upstream `fetchCdnBytes` did `Buffer.from(await res.arrayBuffer())` with no
`AbortSignal` and no byte ceiling, so a huge (or size-lying, or black-holed)
inbound media response buffers the whole body into memory — OOMing the process
and taking down the whole multi-provider Spectrum app. Patched to accept a
`CdnDownloadOptions { signal, maxBytes }`, thread it through
`downloadAndDecrypt`/`downloadPlain`/`downloadMediaFromItem`, pass `signal` to
`fetch`, reject early on a `Content-Length` over the cap, and otherwise stream
`res.body` with a running byte total — cancelling as soon as it exceeds the cap.
The SDK's content mapper drives this with a real download timeout that aborts the
in-flight request.

### P5 — support `upload_full_url` from getUploadUrl (`src/ilink/api/types.ts`, `src/ilink/media/upload.ts`, `src/ilink/cdn/cdn-upload.ts`)

The iLink CDN's `getUploadUrl` now returns a complete `upload_full_url`
(query already carries `encrypted_query_param`, `filekey`, `taskid`) instead of
the bare `upload_param` the client expected, so **every media send failed** with
`getUploadUrl returned no upload_param`. Patched to POST to `upload_full_url`
verbatim when present (falling back to building the URL from `upload_param`),
and to accept either field. Verified end-to-end against a live session.
**Submitted upstream: photon-hq/wechat-ilink-client#3.**

### P6 — provenance-based bot gate (`src/filters.ts`, `src/runtime.ts`)

The QR scanner's `userId` is the credential key, so scanner identity cannot
distinguish user traffic from bot output. Production-shaped USER messages are
addressed to `@im.bot` and are accepted even when `from_user_id` equals the
credential. Protocol BOT messages, unknown direction, and exact
credential-scoped matches against durable outbound client-id receipts are
filtered before claim/emit. Every outbound request client id is registered
before provider I/O (including each multipart request) and settled afterward;
the optional store hooks keep exact matching durable across races and restarts.

### P7 — current connector identity (`src/ilink/api/client.ts`)

The backend now rejects the embedded client's old `standalone-0.1.0` identity
with an upgrade-required error. Requests now match Tencent connector `2.4.6`:
`base_info.channel_version` is `2.4.6`, `iLink-App-Id` is `bot`, and
`iLink-App-ClientVersion` is the packed decimal value `132102`. The same common
headers are sent on POSTs and both QR endpoints, `base_info.bot_agent` identifies
this independent SDK, and a validated `channelVersion` override derives both
wire representations so they cannot drift. This compatibility version is
deliberately separate from this package's own release version.
