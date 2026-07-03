/**
 * The provider runtime: an owned claim-before-emit poll loop.
 *
 * Why not the client's built-in monitor? Because it persists the cursor BEFORE
 * dispatching a batch, which loses messages on a mid-batch crash. Here, every
 * poll commits (messages + tokens + cursor) to the durable store in one
 * `claimBatch`, and only then emits into Spectrum. A crash before the commit
 * replays from the stale cursor (dedupe absorbs it); a crash after the commit
 * re-emits from the startup sweep. Emit into Spectrum is fire-and-forget past
 * the broadcast boundary, so "emitted" never means "processed" — the app acks
 * out-of-band via the `ackDispatched` action, and unacked rows are re-swept.
 */
import {
  ApiClient,
  LongPollTimeoutError,
  normalizeAccountId,
} from "./ilink/index.js";
import type { GetUpdatesResp, WeixinMessage } from "./ilink/index.js";
import { messageToContent } from "./content.js";
import { filterInbound } from "./filters.js";
import { deterministicMessageKey } from "./keys.js";
import { deliverContent } from "./send.js";
import {
  ContextTokenMissingError,
  type ClaimBatch,
  type ClaimedMessage,
  type HealthSnapshot,
  type IlinkInbound,
  type SessionState,
  type WeChatIlinkConfig,
} from "./types.js";
import type { Content } from "@spectrum-ts/core";

/** iLink errcode signalling an expired bot session. */
const SESSION_EXPIRED_ERRCODE = -14;
const RETRY_DELAY_MS = 2_000;
const BACKOFF_DELAY_MS = 30_000;
const MAX_CONSECUTIVE_BEFORE_BACKOFF = 3;
const HEARTBEAT_MIN_INTERVAL_MS = 15_000;

type EmitFn = (record: IlinkInbound) => Promise<void>;

const delay = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class IlinkRuntime {
  readonly config: WeChatIlinkConfig;
  private api: ApiClient | null = null;
  private accountId: string | undefined;
  private currentToken: string | undefined;
  /** A token that returned -14; do not re-adopt it — wait for a fresh one. */
  private expiredToken: string | undefined;

  private cursor = "";
  private readonly contextTokens = new Map<string, string>();

  // Health
  private sessionState: SessionState = "starting";
  private startedAt = 0;
  private lastRealResponseAt: number | null = null;
  private lastPollAt: number | null = null;
  private consecutiveErrors = 0;
  private readonly filterCounters: Record<string, number> = {};
  private lastError: string | null = null;
  private lastHeartbeatLoggedAt = 0;

  // Lifecycle
  private controller?: AbortController;
  private loopDone: Promise<void> = Promise.resolve();
  private releaseExclusive?: () => Promise<void>;
  private stopping = false;
  private sweeping = false;

  // Send pacing
  private lastSend = 0;
  private sendChain: Promise<void> = Promise.resolve();

  constructor(config: WeChatIlinkConfig) {
    this.config = config;
  }

  private log(msg: string): void {
    console.error(`[wechat-ilink] ${msg}`);
  }

  // -----------------------------------------------------------------------
  // Public lifecycle (driven by the provider's messages() stream)
  // -----------------------------------------------------------------------

  start(emit: EmitFn, end: (error?: unknown) => void): void {
    this.controller = new AbortController();
    this.loopDone = this.run(emit, this.controller.signal)
      .then(() => end())
      .catch((err) => {
        // The poll loop is the only health writer; if it dies, health must not
        // stay frozen at its last value (an external watchdog would never
        // restart a silently-dead provider).
        this.sessionState = "down";
        this.lastError = errMessage(err);
        end(err);
      });
  }

  async stop(): Promise<void> {
    if (this.stopping) {
      await this.loopDone.catch(() => {});
      return;
    }
    this.stopping = true;
    this.controller?.abort();
    await this.loopDone.catch(() => {});
    if (this.releaseExclusive) {
      await this.releaseExclusive().catch(() => {});
      this.releaseExclusive = undefined;
    }
  }

  // -----------------------------------------------------------------------
  // Main loop
  // -----------------------------------------------------------------------

  private async run(emit: EmitFn, signal: AbortSignal): Promise<void> {
    this.startedAt = Date.now();
    if (this.config.store.acquireExclusive) {
      this.releaseExclusive = await this.config.store.acquireExclusive();
    }

    await this.ensureReady(signal);
    if (signal.aborted) return;

    // Recover anything claimed but not dispatched before a prior crash.
    if (!this.config.shadow) {
      await this.sweepUnacked(emit).catch((err) =>
        this.log(`startup sweep failed: ${errMessage(err)}`),
      );
    }

    let reemitTimer: ReturnType<typeof setInterval> | undefined;
    if (this.config.reemitUnackedMs > 0 && !this.config.shadow) {
      reemitTimer = setInterval(() => {
        void this.sweepUnacked(emit).catch(() => {});
      }, this.config.reemitUnackedMs);
      reemitTimer.unref?.();
    }

    let nextTimeoutMs = this.config.longPollTimeoutMs;
    try {
      while (!signal.aborted) {
        if (!this.api) {
          // Session expired mid-run; wait for a fresh credential.
          await this.ensureReady(signal);
          if (signal.aborted) break;
        }

        let resp: GetUpdatesResp;
        try {
          resp = await this.api!.getUpdates(this.cursor, nextTimeoutMs);
        } catch (err) {
          if (signal.aborted) break;
          if (err instanceof LongPollTimeoutError) {
            // Idle, no news — but the server did not actually respond, so do
            // NOT refresh liveness. A black-holed server accrues staleness.
            continue;
          }
          await this.onPollError(err, signal);
          nextTimeoutMs = this.config.longPollTimeoutMs;
          continue;
        }

        if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
          // Keep the client abort comfortably above the server's hold time so
          // a healthy long-poll never trips the timeout path.
          nextTimeoutMs = resp.longpolling_timeout_ms + 5_000;
        }

        // An error body (getUpdates does NOT throw on ret/errcode) is NOT a
        // healthy poll — mark liveness only after the error checks below, so a
        // line returning application errors forever accrues staleness and
        // trips the wedge/backoff paths instead of reading "ready".
        const apiError =
          (resp.ret != null && resp.ret !== 0) ||
          (resp.errcode != null && resp.errcode !== 0);
        if (apiError) {
          if (
            resp.errcode === SESSION_EXPIRED_ERRCODE ||
            resp.ret === SESSION_EXPIRED_ERRCODE
          ) {
            await this.onSessionExpired();
            nextTimeoutMs = this.config.longPollTimeoutMs;
            continue;
          }
          await this.onPollError(
            new Error(
              `getUpdates ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg ?? ""}`,
            ),
            signal,
          );
          continue;
        }

        // A genuine ret==0/errcode==0 response — refresh liveness even if empty.
        this.markHealthy();

        try {
          await this.processBatch(resp, emit);
          this.consecutiveErrors = 0;
        } catch (err) {
          await this.onClaimError(err, signal);
          // A claim/emit failure can strand already-claimed rows past the
          // advanced cursor (server won't re-deliver them). Re-drive the
          // unacked backlog so recovery does not wait for a process restart.
          if (!this.config.shadow) {
            await this.sweepUnacked(emit).catch(() => {});
          }
        }
      }
    } finally {
      if (reemitTimer) clearInterval(reemitTimer);
    }
  }

  /** Block until credentials exist and the API client is constructed. */
  private async ensureReady(signal: AbortSignal): Promise<void> {
    // Load a persisted cursor once. A transient store failure must not kill the
    // loop (that would permanently strand inbound); retry after a delay.
    while (!this.cursor && !signal.aborted) {
      try {
        this.cursor = (await this.config.store.getCursor()) ?? "";
        break;
      } catch (err) {
        this.sessionState = "down";
        this.lastError = `store.getCursor failed: ${errMessage(err)}`;
        this.log(this.lastError);
        await delay(this.config.credentialPollMs, signal);
      }
    }
    while (!signal.aborted) {
      let creds;
      try {
        creds = await this.config.store.getCredentials();
      } catch (err) {
        this.sessionState = "down";
        this.lastError = `store.getCredentials failed: ${errMessage(err)}`;
        this.log(this.lastError);
        await delay(this.config.credentialPollMs, signal);
        continue;
      }
      const usable =
        creds?.botToken &&
        creds.accountId &&
        creds.botToken !== this.expiredToken;
      if (usable) {
        if (creds!.botToken !== this.currentToken) {
          this.api = new ApiClient({
            baseUrl: this.config.baseUrl ?? creds!.baseUrl,
            cdnBaseUrl: this.config.cdnBaseUrl,
            token: creds!.botToken,
          });
          this.currentToken = creds!.botToken;
          this.accountId = normalizeAccountId(creds!.accountId!);
          this.expiredToken = undefined;
        }
        if (this.sessionState !== "starting") this.sessionState = "ready";
        return;
      }
      // Preserve "expired" (needs a human re-login) rather than masking it as a
      // generic "down".
      if (this.sessionState !== "expired") this.sessionState = "down";
      this.lastError = creds?.botToken ? "credentials expired" : "no credentials";
      this.log(
        creds?.botToken
          ? "WeChat session expired: waiting for a fresh QR login (re-run the login flow)."
          : "WeChat disabled: no iLink credentials. Run the QR login flow to enable.",
      );
      await delay(this.config.credentialPollMs, signal);
    }
  }

  // -----------------------------------------------------------------------
  // Batch processing (the claim-before-emit core)
  // -----------------------------------------------------------------------

  private async processBatch(
    resp: GetUpdatesResp,
    emit: EmitFn,
  ): Promise<void> {
    const msgs = resp.msgs ?? [];

    const accepted: ClaimedMessage[] = [];
    const filtered: { key: string; reason: string }[] = [];
    const contextTokens: Record<string, string> = {};

    for (const msg of msgs) {
      if (msg.from_user_id && msg.context_token) {
        contextTokens[msg.from_user_id] = msg.context_token;
      }
      const key = deterministicMessageKey(msg);
      const verdict = filterInbound(msg);
      if (verdict.accept) {
        accepted.push({ key, message: msg });
      } else {
        filtered.push({ key, reason: verdict.reason });
      }
    }

    // Only advance the cursor when the server gave us a fresh, non-empty one.
    const newCursor =
      resp.get_updates_buf && resp.get_updates_buf !== ""
        ? resp.get_updates_buf
        : this.cursor;

    const batch: ClaimBatch = { accepted, filtered, cursor: newCursor, contextTokens };
    const { freshKeys } = await this.config.store.claimBatch(batch);

    // Commit succeeded — safe to advance in-memory state now.
    this.cursor = newCursor;
    for (const [userId, token] of Object.entries(contextTokens)) {
      this.contextTokens.set(userId, token);
    }
    for (const f of filtered) {
      this.filterCounters[f.reason] = (this.filterCounters[f.reason] ?? 0) + 1;
    }

    if (this.config.shadow) return; // capture only

    const fresh = new Set(freshKeys);
    for (const item of accepted) {
      if (!fresh.has(item.key)) continue; // already emitted in a prior life
      await this.emitClaimed(item, emit);
    }
  }

  /** Build a record for a claimed message and emit it; ack no-op content. */
  private async emitClaimed(item: ClaimedMessage, emit: EmitFn): Promise<void> {
    const content = this.toContent(item.message);
    if (!content) {
      // Passed the filter but yielded nothing renderable — mark handled so it
      // is not re-swept forever.
      await this.config.store.ackDispatched(item.key).catch(() => {});
      return;
    }
    await emit(this.toRecord(item.key, item.message, content));
  }

  private toContent(msg: WeixinMessage): Content | null {
    return messageToContent(msg, {
      cdnBaseUrl: this.api?.cdnBaseUrl ?? this.config.cdnBaseUrl ?? "",
      mediaTimeoutMs: this.config.mediaTimeoutMs,
      maxMediaBytes: this.config.maxMediaBytes,
    });
  }

  private toRecord(
    key: string,
    msg: WeixinMessage,
    content: Content,
  ): IlinkInbound {
    const fromUserId = msg.from_user_id ?? "unknown";
    return {
      id: key,
      content,
      sender: { id: fromUserId },
      space: { id: fromUserId, lineRef: this.config.lineRef },
      timestamp: new Date(msg.create_time_ms ?? Date.now()),
      fromUserId,
      msgType: msg.message_type ?? 0,
    };
  }

  /**
   * Re-emit claimed-but-unacked rows (crash recovery / wedge safety net).
   * Pages through the ENTIRE backlog via keyset pagination so a backlog larger
   * than one page — or a poison head that never acks — cannot hide the tail.
   * Guarded so overlapping invocations (periodic timer + on-failure) don't pile
   * up concurrent full sweeps.
   */
  private async sweepUnacked(emit: EmitFn): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    const PAGE = 200;
    try {
      let afterKey: string | undefined;
      for (;;) {
        const rows = await this.config.store.listUnacked(PAGE, afterKey);
        if (rows.length === 0) break;
        for (const row of rows) {
          await this.emitClaimed(row, emit);
        }
        afterKey = rows[rows.length - 1]!.key;
        if (rows.length < PAGE) break;
      }
    } finally {
      this.sweeping = false;
    }
  }

  // -----------------------------------------------------------------------
  // Health transitions
  // -----------------------------------------------------------------------

  private markHealthy(): void {
    const now = Date.now();
    this.lastRealResponseAt = now;
    this.lastPollAt = now;
    this.consecutiveErrors = 0;
    this.lastError = null;
    if (this.sessionState !== "ready") {
      this.sessionState = "ready";
      if (now - this.lastHeartbeatLoggedAt > HEARTBEAT_MIN_INTERVAL_MS) {
        this.lastHeartbeatLoggedAt = now;
        this.log(`session ready (line=${this.config.lineRef})`);
      }
    }
  }

  private async onPollError(err: unknown, signal: AbortSignal): Promise<void> {
    this.consecutiveErrors++;
    this.lastError = errMessage(err);
    this.log(`poll failed (${this.consecutiveErrors}): ${this.lastError}`);
    this.checkWedge();
    await delay(
      this.consecutiveErrors >= MAX_CONSECUTIVE_BEFORE_BACKOFF
        ? BACKOFF_DELAY_MS
        : RETRY_DELAY_MS,
      signal,
    );
  }

  private async onClaimError(err: unknown, signal: AbortSignal): Promise<void> {
    this.consecutiveErrors++;
    this.lastError = `claim/emit: ${errMessage(err)}`;
    this.log(`claim/emit failed (${this.consecutiveErrors}): ${errMessage(err)}`);
    this.checkWedge();
    await delay(RETRY_DELAY_MS, signal);
  }

  private checkWedge(): void {
    if (this.consecutiveErrors === this.config.wedgeThreshold) {
      this.sessionState = "down";
      this.log(
        `WEDGE ALERT: ${this.consecutiveErrors} consecutive failures on line ` +
          `${this.config.lineRef}. Marking session down; operator attention required.`,
      );
    }
  }

  private async onSessionExpired(): Promise<void> {
    this.sessionState = "expired";
    this.lastError = "session expired (-14)";
    this.log(
      "SESSION EXPIRED (-14): the iLink bot session is dead. Re-login required " +
        "(a fresh QR scan). Provider marked down; polling paused.",
    );
    // Drop the client and remember the dead token so ensureReady waits for a
    // genuinely new credential instead of re-adopting the expired one.
    this.expiredToken = this.currentToken;
    this.api = null;
  }

  // -----------------------------------------------------------------------
  // Send (used by the provider send slot)
  // -----------------------------------------------------------------------

  private async resolveToken(userId: string): Promise<string> {
    const cached = this.contextTokens.get(userId);
    if (cached) return cached;
    const stored = await this.config.store.getContextToken(userId);
    if (stored) {
      this.contextTokens.set(userId, stored);
      return stored;
    }
    throw new ContextTokenMissingError(userId);
  }

  private pace(): Promise<void> {
    const run = this.sendChain.then(async () => {
      const wait = Math.max(0, this.lastSend + this.config.sendPacingMs - Date.now());
      if (wait > 0) await delay(wait);
      this.lastSend = Date.now();
    });
    this.sendChain = run.catch(() => {});
    return run;
  }

  async send(toUserId: string, content: Content): Promise<string> {
    // Capture the client up front: `this.api` can be nulled by a concurrent
    // session expiry while this call awaits, and a stale local reference gives
    // a clean error instead of a null-deref.
    const api = this.api;
    if (!api) {
      throw new Error("WeChat iLink session not ready (no active credentials).");
    }
    await this.pace();
    // Token resolution is deferred into deliverContent so that unsupported
    // content (e.g. a reaction) throws UnsupportedError — which Spectrum core
    // warn-swallows — BEFORE a missing token would throw the non-swallowed
    // ContextTokenMissingError.
    return deliverContent(api, toUserId, content, () =>
      this.resolveToken(toUserId),
    );
  }

  /** Called out-of-band by the app after a message is durably handled. */
  async ackDispatched(key: string): Promise<void> {
    await this.config.store.ackDispatched(key);
  }

  async healthSnapshot(): Promise<HealthSnapshot> {
    let pendingCount = 0;
    try {
      pendingCount = (await this.config.store.listUnacked(1000)).length;
    } catch {
      /* best-effort */
    }
    const now = Date.now();
    const cursorAgeMs =
      this.lastRealResponseAt == null ? null : now - this.lastRealResponseAt;
    // Overlay staleness so a hung line reads down without a timer, in both
    // states that have no fresh response to measure against:
    //  - "ready" but no server response for longer than stalenessMs, and
    //  - "starting" that never got a first response (measured from startedAt).
    let sessionState = this.sessionState;
    if (
      sessionState === "ready" &&
      cursorAgeMs != null &&
      cursorAgeMs > this.config.stalenessMs
    ) {
      sessionState = "down";
    } else if (
      sessionState === "starting" &&
      this.startedAt > 0 &&
      now - this.startedAt > this.config.stalenessMs
    ) {
      sessionState = "down";
    }
    return {
      sessionState,
      cursorAgeMs,
      lastPollAt: this.lastPollAt,
      consecutiveErrors: this.consecutiveErrors,
      filterCounters: { ...this.filterCounters },
      pendingCount,
      lastError: this.lastError,
    };
  }
}
