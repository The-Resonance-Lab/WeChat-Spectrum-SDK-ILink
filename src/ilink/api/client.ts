/**
 * Low-level HTTP API client for the WeChat iLink bot protocol.
 *
 * Endpoints (all POST JSON):
 *   - ilink/bot/getupdates        — long-poll for new messages
 *   - ilink/bot/sendmessage       — send a message (text/image/video/file)
 *   - ilink/bot/getuploadurl      — get CDN upload pre-signed URL
 *   - ilink/bot/getconfig         — get account config (typing ticket, etc.)
 *   - ilink/bot/sendtyping        — send/cancel typing indicator
 *   - ilink/bot/get_bot_qrcode    — initiate QR code login (GET)
 *   - ilink/bot/get_qrcode_status — poll QR scan status (GET)
 */
import crypto from "node:crypto";

import type {
  BaseInfo,
  GetUpdatesResp,
  GetUploadUrlReq,
  GetUploadUrlResp,
  GetConfigResp,
  SendMessageReq,
  SendMessageResp,
  SendTypingReq,
  SendTypingResp,
  QRCodeResponse,
  QRCodeStatusResponse,
} from "./types.js";

// ---------------------------------------------------------------------------
// Errors (patches P1/P2 — see UPSTREAM.md)
// ---------------------------------------------------------------------------

/**
 * P2: raised by getUpdates when the request aborts on the client-side
 * long-poll timeout. Upstream swallowed this as a synthetic empty success,
 * which masks a black-holed server as a healthy poll. The caller decides
 * whether an abort means "idle, no news" or "server never answered".
 */
export class LongPollTimeoutError extends Error {
  /** The cursor that was in flight (unchanged — safe to retry). */
  readonly cursor: string;
  constructor(cursor: string) {
    super("getUpdates long-poll timed out (no server response)");
    this.name = "LongPollTimeoutError";
    this.cursor = cursor;
  }
}

/**
 * P1: raised by sendMessage/sendTyping when the server returns a non-zero
 * `ret` inside an HTTP 200 body. Upstream discarded the response body, so
 * server-level rejections were invisible and reported as successful sends.
 */
export class IlinkApiError extends Error {
  readonly ret: number | undefined;
  readonly endpoint: string;
  constructor(endpoint: string, ret: number | undefined, errmsg?: string) {
    super(`${endpoint} failed: ret=${ret} errmsg=${errmsg ?? ""}`);
    this.name = "IlinkApiError";
    this.ret = ret;
    this.endpoint = endpoint;
  }
}

/** Parse a JSON body, tolerating an empty/whitespace body as `{}`. */
function parseJsonBody<T>(rawText: string): T {
  const trimmed = rawText.trim();
  if (!trimmed) return {} as T;
  return JSON.parse(trimmed) as T;
}

/** Throw IlinkApiError if a send/typing response signals a nonzero ret/errcode. */
function throwIfRejected(
  endpoint: string,
  resp: { ret?: number; errcode?: number; errmsg?: string },
): void {
  if (resp.ret !== undefined && resp.ret !== 0) {
    throw new IlinkApiError(endpoint, resp.ret, resp.errmsg);
  }
  if (resp.errcode !== undefined && resp.errcode !== 0) {
    throw new IlinkApiError(endpoint, resp.errcode, resp.errmsg);
  }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
/**
 * Tencent connector version whose wire contract this client implements.
 *
 * This is intentionally independent of this package's own version. The iLink
 * backend gates requests using both this value and its packed header form.
 */
export const DEFAULT_CHANNEL_VERSION = "2.4.6";
/** iLink application id used by Tencent's connector. */
export const ILINK_APP_ID = "bot";
/** Independent-client attribution (observability only). */
export const DEFAULT_BOT_AGENT = "wechat-ilink-photon-sdk/standalone";

/** Default long-poll timeout for getUpdates requests. */
const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
/** Default timeout for regular API requests. */
const DEFAULT_API_TIMEOUT_MS = 15_000;
/** Default timeout for lightweight requests (getConfig, sendTyping). */
const DEFAULT_CONFIG_TIMEOUT_MS = 10_000;
/** Default client-side timeout for get_qrcode_status long-poll. */
const QR_LONG_POLL_TIMEOUT_MS = 35_000;
/** Default bot_type value. */
export const DEFAULT_BOT_TYPE = "3";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

/** X-WECHAT-UIN header: random uint32 -> decimal string -> base64. */
function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

/**
 * Pack semver as the uint32 expected by iLink-App-ClientVersion:
 * 0x00MMNNPP (major << 16 | minor << 8 | patch).
 */
function buildClientVersion(version: string): number {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    version.trim(),
  );
  if (!match) {
    throw new TypeError(
      `Invalid iLink channelVersion ${JSON.stringify(version)}; expected semantic version X.Y.Z`,
    );
  }

  const parts = match.slice(1, 4).map(Number);
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    throw new RangeError(
      `Invalid iLink channelVersion ${JSON.stringify(version)}; each component must be between 0 and 255`,
    );
  }

  const [major = 0, minor = 0, patch = 0] = parts;
  return (major << 16) | (minor << 8) | patch;
}

/** Whether a value can be represented consistently in both iLink fields. */
export function isValidChannelVersion(version: string): boolean {
  try {
    buildClientVersion(version);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// API client options
// ---------------------------------------------------------------------------

export interface ApiClientOptions {
  baseUrl?: string;
  cdnBaseUrl?: string;
  token?: string;
  /** Connector compatibility version sent in the body and packed header. */
  channelVersion?: string;
  /** Upstream app identity sent as base_info.bot_agent (observability only). */
  botAgent?: string;
  /** Optional SKRouteTag header. */
  routeTag?: string;
}

// ---------------------------------------------------------------------------
// ApiClient
// ---------------------------------------------------------------------------

export class ApiClient {
  readonly baseUrl: string;
  readonly cdnBaseUrl: string;
  private token?: string;
  private readonly channelVersion: string;
  private readonly appClientVersion: number;
  private readonly botAgent: string;
  private readonly routeTag?: string;

  constructor(opts: ApiClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this.cdnBaseUrl = opts.cdnBaseUrl ?? CDN_BASE_URL;
    this.token = opts.token;
    this.channelVersion = (
      opts.channelVersion ?? DEFAULT_CHANNEL_VERSION
    ).trim();
    this.appClientVersion = buildClientVersion(this.channelVersion);
    this.botAgent = opts.botAgent?.trim() || DEFAULT_BOT_AGENT;
    this.routeTag = opts.routeTag;
  }

  /** Update the bearer token (after QR login). */
  setToken(token: string): void {
    this.token = token;
  }

  getToken(): string | undefined {
    return this.token;
  }

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  private buildBaseInfo(): BaseInfo {
    return {
      channel_version: this.channelVersion,
      bot_agent: this.botAgent,
    };
  }

  private buildCommonHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "iLink-App-Id": ILINK_APP_ID,
      "iLink-App-ClientVersion": String(this.appClientVersion),
    };
    if (this.routeTag) {
      headers.SKRouteTag = this.routeTag;
    }
    return headers;
  }

  private buildHeaders(): Record<string, string> {
    // P3: do NOT set Content-Length manually. fetch/undici computes it from the
    // body and rejects a caller-set Content-Length (UND_ERR_INVALID_ARG),
    // which broke every request under Node's bundled undici.
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": randomWechatUin(),
      ...this.buildCommonHeaders(),
    };
    if (this.token?.trim()) {
      headers.Authorization = `Bearer ${this.token.trim()}`;
    }
    return headers;
  }

  /**
   * POST JSON to an iLink API endpoint with timeout + abort.
   */
  private async apiFetch(params: {
    endpoint: string;
    body: string;
    timeoutMs: number;
  }): Promise<string> {
    const base = ensureTrailingSlash(this.baseUrl);
    const url = new URL(params.endpoint, base);
    const headers = this.buildHeaders();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs);
    try {
      const res = await fetch(url.toString(), {
        method: "POST",
        headers,
        body: params.body,
        signal: controller.signal,
      });
      clearTimeout(timer);
      const rawText = await res.text();
      if (!res.ok) {
        throw new Error(`API ${params.endpoint} ${res.status}: ${rawText}`);
      }
      return rawText;
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  }

  // -----------------------------------------------------------------------
  // Public API methods
  // -----------------------------------------------------------------------

  /**
   * Long-poll for new messages. Returns empty response on client-side timeout
   * (normal for long-poll).
   */
  async getUpdates(
    getUpdatesBuf: string,
    timeoutMs?: number,
  ): Promise<GetUpdatesResp> {
    const timeout = timeoutMs ?? DEFAULT_LONG_POLL_TIMEOUT_MS;
    try {
      const rawText = await this.apiFetch({
        endpoint: "ilink/bot/getupdates",
        body: JSON.stringify({
          get_updates_buf: getUpdatesBuf,
          base_info: this.buildBaseInfo(),
        }),
        timeoutMs: timeout,
      });
      return parseJsonBody<GetUpdatesResp>(rawText);
    } catch (err) {
      // P2: surface a client-side long-poll timeout as a distinct, typed
      // signal instead of a synthetic empty success (which would keep a
      // black-holed server looking healthy).
      if (err instanceof Error && err.name === "AbortError") {
        throw new LongPollTimeoutError(getUpdatesBuf);
      }
      throw err;
    }
  }

  /**
   * Send a message downstream. P1: parses the response body and throws
   * `IlinkApiError` on a non-zero `ret` OR `errcode` (a server rejection —
   * including session-expiry `-14` — inside an HTTP 200 body).
   *
   * NOTE: an empty/whitespace 200 body cannot be verified and is treated as
   * success (the server's success-body shape is unobserved here). If the
   * backend is found to always return a body, tighten this to reject empties.
   */
  async sendMessage(req: SendMessageReq): Promise<SendMessageResp> {
    const rawText = await this.apiFetch({
      endpoint: "ilink/bot/sendmessage",
      body: JSON.stringify({ ...req, base_info: this.buildBaseInfo() }),
      timeoutMs: DEFAULT_API_TIMEOUT_MS,
    });
    const resp = parseJsonBody<SendMessageResp>(rawText);
    throwIfRejected("sendmessage", resp);
    return resp;
  }

  /** Get a pre-signed CDN upload URL. */
  async getUploadUrl(
    req: GetUploadUrlReq,
  ): Promise<GetUploadUrlResp> {
    const rawText = await this.apiFetch({
      endpoint: "ilink/bot/getuploadurl",
      body: JSON.stringify({
        ...req,
        base_info: this.buildBaseInfo(),
      }),
      timeoutMs: DEFAULT_API_TIMEOUT_MS,
    });
    return JSON.parse(rawText) as GetUploadUrlResp;
  }

  /** Fetch bot config (includes typing_ticket) for a given user. */
  async getConfig(
    ilinkUserId: string,
    contextToken?: string,
  ): Promise<GetConfigResp> {
    const rawText = await this.apiFetch({
      endpoint: "ilink/bot/getconfig",
      body: JSON.stringify({
        ilink_user_id: ilinkUserId,
        context_token: contextToken,
        base_info: this.buildBaseInfo(),
      }),
      timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    });
    return JSON.parse(rawText) as GetConfigResp;
  }

  /**
   * Send a typing indicator. P1: parses the response body and throws
   * `IlinkApiError` on a non-zero `ret`.
   */
  async sendTyping(req: SendTypingReq): Promise<SendTypingResp> {
    const rawText = await this.apiFetch({
      endpoint: "ilink/bot/sendtyping",
      body: JSON.stringify({
        ...req,
        base_info: this.buildBaseInfo(),
      }),
      timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    });
    const resp = parseJsonBody<SendTypingResp>(rawText);
    throwIfRejected("sendtyping", resp);
    return resp;
  }

  // -----------------------------------------------------------------------
  // QR code login (these use GET, not POST)
  // -----------------------------------------------------------------------

  /** Fetch a new QR code for bot login. */
  async getQRCode(botType?: string): Promise<QRCodeResponse> {
    const base = ensureTrailingSlash(this.baseUrl);
    const bt = botType ?? DEFAULT_BOT_TYPE;
    const url = new URL(
      `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(bt)}`,
      base,
    );

    const headers = this.buildCommonHeaders();

    const res = await fetch(url.toString(), { headers });
    if (!res.ok) {
      const body = await res.text().catch(() => "(unreadable)");
      throw new Error(
        `Failed to fetch QR code: ${res.status} ${res.statusText}: ${body}`,
      );
    }
    return (await res.json()) as QRCodeResponse;
  }

  /**
   * Long-poll the QR code scan status.
   * Returns `{ status: "wait" }` on client-side timeout.
   */
  async pollQRCodeStatus(
    qrcode: string,
  ): Promise<QRCodeStatusResponse> {
    const base = ensureTrailingSlash(this.baseUrl);
    const url = new URL(
      `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
      base,
    );

    const headers = this.buildCommonHeaders();

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      QR_LONG_POLL_TIMEOUT_MS,
    );
    try {
      const res = await fetch(url.toString(), {
        headers,
        signal: controller.signal,
      });
      clearTimeout(timer);
      const rawText = await res.text();
      if (!res.ok) {
        throw new Error(
          `Failed to poll QR status: ${res.status} ${res.statusText}: ${rawText}`,
        );
      }
      return JSON.parse(rawText) as QRCodeStatusResponse;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof Error && err.name === "AbortError") {
        return { status: "wait" };
      }
      throw err;
    }
  }
}
