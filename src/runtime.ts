/**
 * The provider runtime: an owned claim-before-emit poll loop.
 *
 * Why not the client's built-in monitor? Because it persists the cursor BEFORE
 * dispatching a batch, which loses messages on a mid-batch crash. Here, every
 * poll commits (messages + tokens + cursor) to the durable store in one
 * `claimBatch`, and only then emits into Spectrum. A crash before the commit
 * replays from the stale cursor (dedupe absorbs it); a crash after the commit
 * re-emits from the startup sweep. Emit into Spectrum is fire-and-forget past
 * the broadcast boundary, so "emitted" never means "processed" - the app acks
 * out-of-band via the `ackDispatched` action, and unacked rows are re-swept.
 */
import {
  ApiClient,
  IlinkApiError,
  LongPollTimeoutError,
  normalizeAccountId,
} from "./ilink/index.js";
import type {
  GetUpdatesResp,
  SendMessageLifecycle,
  WeixinMessage,
} from "./ilink/index.js";
import { messageToContent } from "./content.js";
import { filterInbound, hasBotRecipientDirectionHint } from "./filters.js";
import { deterministicMessageKey } from "./keys.js";
import { deliverContent } from "./send.js";
import {
  ContextTokenMissingError,
  SessionExpiredError,
  type ClaimBatch,
  type ClaimedMessage,
  type FilteredMessage,
  type HealthSnapshot,
  type IlinkCredentials,
  type IlinkInbound,
  type IlinkSessionHealth,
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
const TYPING_TICKET_TTL_MS = 20 * 60 * 60 * 1000;

type EmitFn = (record: IlinkInbound) => Promise<void>;

type TypingState = "start" | "stop";

interface RuntimeSession {
  credentialKey: string;
  accountId: string;
  userId?: string;
  currentToken: string;
  api: ApiClient | null;
  cursor: string;
  contextTokens: Map<string, string>;
  typingTickets: Map<string, { ticket: string; expiresAt: number }>;
  sessionState: SessionState;
  startedAt: number;
  lastRealResponseAt: number | null;
  lastPollAt: number | null;
  consecutiveErrors: number;
  lastError: string | null;
  lastHeartbeatLoggedAt: number;
  lastSend: number;
  sendChain: Promise<void>;
  controller: AbortController;
  loopDone: Promise<void>;
  removeParentAbort?: () => void;
}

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

function isSessionExpiredError(err: unknown): boolean {
  return err instanceof IlinkApiError && err.ret === SESSION_EXPIRED_ERRCODE;
}

function credentialKeyForCredentials(creds: IlinkCredentials): string {
  return creds.userId?.trim() || creds.accountId.trim() || "default";
}

function encodeAddressPart(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decodeAddressPart(value: string): string {
  try {
    if (/^[A-Za-z0-9_-]+$/.test(value)) {
      const decoded = Buffer.from(value, "base64url").toString("utf8");
      if (encodeAddressPart(decoded) === value) return decoded;
    }
  } catch {
    // Fall through to URI/raw decoding.
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function scopedUserAddress(credentialKey: string, userId: string): string {
  return `ilink:${encodeAddressPart(credentialKey)}:${encodeAddressPart(userId)}`;
}

function parseScopedUserAddress(value: string): {
  credentialKey: string | null;
  userId: string;
} {
  if (!value.startsWith("ilink:")) return { credentialKey: null, userId: value };
  const rest = value.slice("ilink:".length);
  const split = rest.indexOf(":");
  if (split <= 0) return { credentialKey: null, userId: value };
  return {
    credentialKey: decodeAddressPart(rest.slice(0, split)),
    userId: decodeAddressPart(rest.slice(split + 1)),
  };
}

export class IlinkRuntime {
  readonly config: WeChatIlinkConfig;

  private readonly sessions = new Map<string, RuntimeSession>();
  private readonly filterCounters: Record<string, number> = {};

  private sessionState: SessionState = "starting";
  private startedAt = 0;
  private lastError: string | null = null;

  private controller?: AbortController;
  private loopDone: Promise<void> = Promise.resolve();
  private releaseExclusive?: () => Promise<void>;
  private stopping = false;
  private sweeping = false;
  private noCredentialsLogged = false;

  constructor(config: WeChatIlinkConfig) {
    this.config = config;
  }

  private log(msg: string): void {
    console.error(`[wechat-ilink] ${msg}`);
  }

  start(emit: EmitFn, end: (error?: unknown) => void): void {
    this.controller = new AbortController();
    this.loopDone = this.run(emit, this.controller.signal)
      .then(() => end())
      .catch((err) => {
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

  private async run(emit: EmitFn, signal: AbortSignal): Promise<void> {
    this.startedAt = Date.now();
    if (this.config.store.acquireExclusive) {
      this.releaseExclusive = await this.config.store.acquireExclusive();
    }

    let reemitTimer: ReturnType<typeof setInterval> | undefined;
    if (this.config.reemitUnackedMs > 0 && !this.config.shadow) {
      reemitTimer = setInterval(() => {
        void this.sweepUnacked(emit).catch(() => {});
      }, this.config.reemitUnackedMs);
      reemitTimer.unref?.();
    }

    let startupSweepDone = false;
    try {
      while (!signal.aborted) {
        await this.reconcileSessions(emit, signal);
        if (!startupSweepDone && !this.config.shadow && this.sessions.size > 0) {
          startupSweepDone = true;
          await this.sweepUnacked(emit).catch((err) =>
            this.log(`startup sweep failed: ${errMessage(err)}`),
          );
        }
        await delay(Math.min(this.config.credentialPollMs, 5_000), signal);
      }
    } finally {
      if (reemitTimer) clearInterval(reemitTimer);
      await this.stopAllSessions();
    }
  }

  private async loadCredentials(): Promise<IlinkCredentials[]> {
    if (typeof this.config.store.listCredentials === "function") {
      return this.config.store.listCredentials();
    }
    const one = await this.config.store.getCredentials();
    return one ? [one] : [];
  }

  private async reconcileSessions(
    emit: EmitFn,
    signal: AbortSignal,
  ): Promise<void> {
    let credsList: IlinkCredentials[];
    try {
      credsList = await this.loadCredentials();
    } catch (err) {
      this.sessionState = "down";
      this.lastError = `store.listCredentials failed: ${errMessage(err)}`;
      this.log(this.lastError);
      return;
    }

    const seen = new Set<string>();
    if (credsList.length === 0) {
      this.sessionState = "down";
      this.lastError = "no credentials";
      if (!this.noCredentialsLogged) {
        this.noCredentialsLogged = true;
        this.log("WeChat disabled: no iLink credentials. Run the QR login flow to enable.");
      }
    } else {
      this.noCredentialsLogged = false;
    }

    for (const creds of credsList) {
      const credentialKey = credentialKeyForCredentials(creds);
      seen.add(credentialKey);
      if (!creds.botToken || !creds.accountId) continue;

      const existing = this.sessions.get(credentialKey);
      if (existing && existing.currentToken === creds.botToken) continue;
      if (existing) await this.stopSession(existing);
      this.startSession(credentialKey, creds, emit, signal);
    }

    for (const [key, session] of [...this.sessions]) {
      if (!seen.has(key)) {
        await this.stopSession(session);
        this.sessions.delete(key);
      }
    }
  }

  private startSession(
    credentialKey: string,
    creds: IlinkCredentials,
    emit: EmitFn,
    parentSignal: AbortSignal,
  ): void {
    const session: RuntimeSession = {
      credentialKey,
      accountId: normalizeAccountId(creds.accountId),
      userId: creds.userId,
      currentToken: creds.botToken,
      api: new ApiClient({
        baseUrl: this.config.baseUrl ?? creds.baseUrl,
        cdnBaseUrl: this.config.cdnBaseUrl,
        token: creds.botToken,
        channelVersion: this.config.channelVersion,
        botAgent: this.config.botAgent,
      }),
      cursor: "",
      contextTokens: new Map(),
      typingTickets: new Map(),
      sessionState: "starting",
      startedAt: Date.now(),
      lastRealResponseAt: null,
      lastPollAt: null,
      consecutiveErrors: 0,
      lastError: null,
      lastHeartbeatLoggedAt: 0,
      lastSend: 0,
      sendChain: Promise.resolve(),
      controller: new AbortController(),
      loopDone: Promise.resolve(),
    };

    const abort = () => session.controller.abort();
    parentSignal.addEventListener("abort", abort, { once: true });
    session.removeParentAbort = () => parentSignal.removeEventListener("abort", abort);
    if (parentSignal.aborted) session.controller.abort();

    this.sessions.set(credentialKey, session);
    session.loopDone = this.runSession(session, emit, session.controller.signal).catch(
      (err) => {
        if (session.controller.signal.aborted) return;
        session.sessionState = "down";
        session.lastError = errMessage(err);
        this.lastError = session.lastError;
        this.log(`session ${credentialKey} stopped unexpectedly: ${session.lastError}`);
      },
    );
  }

  private async stopSession(session: RuntimeSession): Promise<void> {
    session.controller.abort();
    session.removeParentAbort?.();
    await session.loopDone.catch(() => {});
  }

  private async stopAllSessions(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const session of sessions) session.controller.abort();
    await Promise.all(sessions.map((session) => this.stopSession(session)));
    this.sessions.clear();
  }

  private async runSession(
    session: RuntimeSession,
    emit: EmitFn,
    signal: AbortSignal,
  ): Promise<void> {
    await this.loadCursor(session, signal);
    let nextTimeoutMs = this.config.longPollTimeoutMs;

    while (!signal.aborted) {
      if (!session.api) return;

      let resp: GetUpdatesResp;
      try {
        resp = await session.api.getUpdates(session.cursor, nextTimeoutMs);
      } catch (err) {
        if (signal.aborted) break;
        if (err instanceof LongPollTimeoutError) continue;
        await this.onPollError(session, err, signal);
        nextTimeoutMs = this.config.longPollTimeoutMs;
        continue;
      }

      if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
        nextTimeoutMs = resp.longpolling_timeout_ms + 5_000;
      }

      const apiError =
        (resp.ret != null && resp.ret !== 0) ||
        (resp.errcode != null && resp.errcode !== 0);
      if (apiError) {
        if (
          resp.errcode === SESSION_EXPIRED_ERRCODE ||
          resp.ret === SESSION_EXPIRED_ERRCODE
        ) {
          await this.onSessionExpired(session);
          return;
        }
        await this.onPollError(
          session,
          new Error(
            `getUpdates ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg ?? ""}`,
          ),
          signal,
        );
        continue;
      }

      this.markHealthy(session);

      try {
        await this.processBatch(session, resp, emit);
        session.consecutiveErrors = 0;
      } catch (err) {
        await this.onClaimError(session, err, signal);
        if (!this.config.shadow) {
          await this.sweepUnacked(emit).catch(() => {});
        }
      }
    }
  }

  private async loadCursor(
    session: RuntimeSession,
    signal: AbortSignal,
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        session.cursor =
          (await this.config.store.getCursor(session.credentialKey)) ?? "";
        return;
      } catch (err) {
        session.sessionState = "down";
        session.lastError = `store.getCursor(${session.credentialKey}) failed: ${errMessage(err)}`;
        this.lastError = session.lastError;
        this.log(session.lastError);
        await delay(this.config.credentialPollMs, signal);
      }
    }
  }

  private async processBatch(
    session: RuntimeSession,
    resp: GetUpdatesResp,
    emit: EmitFn,
  ): Promise<void> {
    const msgs = resp.msgs ?? [];

    const matchedOutboundClientIds = await this.matchOutboundClientIds(
      session.credentialKey,
      msgs.flatMap((msg) => (msg.client_id ? [msg.client_id] : [])),
    );

    const accepted: ClaimedMessage[] = [];
    const filtered: FilteredMessage[] = [];
    const contextTokens: Record<string, string> = {};
    let shadowBotRecipientDirectionCount = 0;

    for (const msg of msgs) {
      const key = deterministicMessageKey(msg, session.credentialKey);
      const shadowBotRecipientDirection = hasBotRecipientDirectionHint(
        msg,
        session.credentialKey,
      );
      if (shadowBotRecipientDirection) {
        shadowBotRecipientDirectionCount += 1;
      }
      const verdict = filterInbound(msg, {
        exactOutboundReceipt: Boolean(
          msg.client_id && matchedOutboundClientIds.has(msg.client_id),
        ),
      });
      if (
        verdict.provenance === "user" &&
        msg.from_user_id &&
        msg.context_token
      ) {
        contextTokens[msg.from_user_id] = msg.context_token;
      }
      if (verdict.accept) {
        accepted.push({ credentialKey: session.credentialKey, key, message: msg });
      } else {
        filtered.push({
          key,
          reason: verdict.reason,
          message: msg,
          provenance: verdict.provenance,
          ...(shadowBotRecipientDirection
            ? { shadowBotRecipientDirection: true }
            : {}),
        });
      }
    }

    const newCursor =
      resp.get_updates_buf && resp.get_updates_buf !== ""
        ? resp.get_updates_buf
        : session.cursor;

    const batch: ClaimBatch = {
      credentialKey: session.credentialKey,
      accepted,
      filtered,
      cursor: newCursor,
      contextTokens,
    };
    const { freshKeys } = await this.config.store.claimBatch(batch);

    if (shadowBotRecipientDirectionCount > 0) {
      this.filterCounters.shadow_bot_recipient_direction =
        (this.filterCounters.shadow_bot_recipient_direction ?? 0) +
        shadowBotRecipientDirectionCount;
    }

    for (const item of filtered) {
      if (
        item.reason !== "outbound_echo_exact" ||
        !item.message?.client_id ||
        !this.config.store.markOutboundReceiptMatched
      ) {
        continue;
      }
      await this.config.store
        .markOutboundReceiptMatched({
          credentialKey: session.credentialKey,
          clientId: item.message.client_id,
          providerMessageKey: item.key,
          matchedAt: Date.now(),
        })
        .catch((error) => {
          this.log(`markOutboundReceiptMatched failed: ${errMessage(error)}`);
        });
    }

    session.cursor = newCursor;
    for (const [userId, token] of Object.entries(contextTokens)) {
      session.contextTokens.set(userId, token);
    }
    for (const f of filtered) {
      this.filterCounters[f.reason] = (this.filterCounters[f.reason] ?? 0) + 1;
    }

    if (this.config.shadow) return;

    const fresh = new Set(freshKeys);
    for (const item of accepted) {
      if (!fresh.has(item.key)) continue;
      await this.emitClaimed(item, emit);
    }
  }

  private async emitClaimed(item: ClaimedMessage, emit: EmitFn): Promise<void> {
    const credentialKey =
      item.credentialKey ?? this.credentialKeyFromMessageKey(item.key);
    const session = credentialKey
      ? this.sessions.get(credentialKey)
      : this.onlyReadySession();
    if (!session) {
      this.log(
        `claimed message ${item.key} is waiting for credential ${credentialKey ?? "(unknown)"}`,
      );
      return;
    }

    const clientId = item.message.client_id;
    const matches = await this.matchOutboundClientIds(
      session.credentialKey,
      clientId ? [clientId] : [],
    );
    const replayVerdict = filterInbound(item.message, {
      exactOutboundReceipt: Boolean(clientId && matches.has(clientId)),
    });
    if (!replayVerdict.accept) {
      await this.config.store.ackDispatched(item.key).catch(() => {});
      this.filterCounters[replayVerdict.reason] =
        (this.filterCounters[replayVerdict.reason] ?? 0) + 1;
      if (
        replayVerdict.reason === "outbound_echo_exact" &&
        clientId &&
        this.config.store.markOutboundReceiptMatched
      ) {
        await this.config.store
          .markOutboundReceiptMatched({
            credentialKey: session.credentialKey,
            clientId,
            providerMessageKey: item.key,
            matchedAt: Date.now(),
          })
          .catch((error) => {
            this.log(`markOutboundReceiptMatched failed: ${errMessage(error)}`);
          });
      }
      return;
    }

    const content = this.toContent(item.message, session);
    if (!content) {
      await this.config.store.ackDispatched(item.key).catch(() => {});
      return;
    }
    await emit(this.toRecord(item.key, item.message, content, session.credentialKey));
  }

  private credentialKeyFromMessageKey(key: string): string | null {
    if (!key.startsWith("ilink:")) return null;
    const parts = key.split(":");
    if (parts.length < 5) return null;
    return decodeAddressPart(parts[1]!);
  }

  private async matchOutboundClientIds(
    credentialKey: string,
    clientIds: readonly string[],
  ): Promise<Set<string>> {
    if (clientIds.length === 0 || !this.config.store.matchOutboundClientIds) {
      return new Set();
    }
    try {
      return new Set(
        await this.config.store.matchOutboundClientIds(
          credentialKey,
          [...new Set(clientIds)],
        ),
      );
    } catch (error) {
      // A configured durable matcher is part of the safety boundary. Propagate
      // failure so the cursor stays stale and the batch retries; silently
      // treating a lookup outage as "no match" could emit an exact echo.
      this.log(`matchOutboundClientIds failed: ${errMessage(error)}`);
      throw error;
    }
  }

  private toContent(msg: WeixinMessage, session: RuntimeSession): Content | null {
    return messageToContent(msg, {
      cdnBaseUrl: session.api?.cdnBaseUrl ?? this.config.cdnBaseUrl ?? "",
      mediaTimeoutMs: this.config.mediaTimeoutMs,
      maxMediaBytes: this.config.maxMediaBytes,
    });
  }

  private toRecord(
    key: string,
    msg: WeixinMessage,
    content: Content,
    credentialKey: string,
  ): IlinkInbound {
    const fromUserId = msg.from_user_id ?? "unknown";
    const address = scopedUserAddress(credentialKey, fromUserId);
    return {
      id: key,
      content,
      sender: { id: address },
      space: { id: address, lineRef: this.config.lineRef, credentialKey },
      timestamp: new Date(msg.create_time_ms ?? Date.now()),
      fromUserId,
      credentialKey,
      msgType: msg.message_type ?? 0,
    };
  }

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

  private markHealthy(session: RuntimeSession): void {
    const now = Date.now();
    session.lastRealResponseAt = now;
    session.lastPollAt = now;
    session.consecutiveErrors = 0;
    session.lastError = null;
    if (session.sessionState !== "ready") {
      session.sessionState = "ready";
      if (now - session.lastHeartbeatLoggedAt > HEARTBEAT_MIN_INTERVAL_MS) {
        session.lastHeartbeatLoggedAt = now;
        this.log(
          `session ready (line=${this.config.lineRef}, credential=${session.credentialKey})`,
        );
      }
    }
    this.sessionState = "ready";
    this.lastError = null;
  }

  private async onPollError(
    session: RuntimeSession,
    err: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    session.consecutiveErrors++;
    session.lastError = errMessage(err);
    this.lastError = session.lastError;
    this.log(
      `poll failed (${session.credentialKey}, ${session.consecutiveErrors}): ${session.lastError}`,
    );
    this.checkWedge(session);
    await delay(
      session.consecutiveErrors >= MAX_CONSECUTIVE_BEFORE_BACKOFF
        ? BACKOFF_DELAY_MS
        : RETRY_DELAY_MS,
      signal,
    );
  }

  private async onClaimError(
    session: RuntimeSession,
    err: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    session.consecutiveErrors++;
    session.lastError = `claim/emit: ${errMessage(err)}`;
    this.lastError = session.lastError;
    this.log(
      `claim/emit failed (${session.credentialKey}, ${session.consecutiveErrors}): ${errMessage(err)}`,
    );
    this.checkWedge(session);
    await delay(RETRY_DELAY_MS, signal);
  }

  private checkWedge(session: RuntimeSession): void {
    if (session.consecutiveErrors === this.config.wedgeThreshold) {
      session.sessionState = "down";
      this.log(
        `WEDGE ALERT: ${session.consecutiveErrors} consecutive failures on line ` +
          `${this.config.lineRef} credential ${session.credentialKey}. ` +
          "Marking session down; operator attention required.",
      );
    }
  }

  private async onSessionExpired(session: RuntimeSession): Promise<void> {
    session.sessionState = "expired";
    session.lastError = "session expired (-14)";
    this.lastError = session.lastError;
    this.log(
      `SESSION EXPIRED (-14): iLink credential ${session.credentialKey} is dead. ` +
        "Re-login required for that scanner; polling paused for this session.",
    );
    if (typeof this.config.store.markCredentialExpired === "function") {
      try {
        await this.config.store.markCredentialExpired(
          session.credentialKey,
          session.currentToken,
        );
      } catch (err) {
        this.log(
          `failed to persist expired credential ${session.credentialKey}: ${errMessage(err)}`,
        );
      }
    }
    session.api = null;
  }

  private async rethrowSessionExpiry(
    session: RuntimeSession,
    err: unknown,
  ): Promise<never> {
    if (isSessionExpiredError(err)) {
      await this.onSessionExpired(session);
      throw new SessionExpiredError();
    }
    throw err;
  }

  private onlyReadySession(): RuntimeSession | null {
    const now = Date.now();
    const ready = [...this.sessions.values()].filter(
      (session) =>
        session.api && this.sessionSnapshot(session, now).sessionState === "ready",
    );
    return ready.length === 1 ? ready[0]! : null;
  }

  private sessionSnapshot(
    session: RuntimeSession,
    now: number,
  ): IlinkSessionHealth {
    const cursorAgeMs =
      session.lastRealResponseAt == null ? null : now - session.lastRealResponseAt;
    let sessionState = session.sessionState;
    if (
      sessionState === "ready" &&
      cursorAgeMs != null &&
      cursorAgeMs > this.config.stalenessMs
    ) {
      sessionState = "down";
    } else if (
      sessionState === "starting" &&
      now - session.startedAt > this.config.stalenessMs
    ) {
      sessionState = "down";
    }
    return {
      credentialKey: session.credentialKey,
      accountId: session.accountId,
      userId: session.userId ?? null,
      sessionState,
      cursorAgeMs,
      lastPollAt: session.lastPollAt,
      consecutiveErrors: session.consecutiveErrors,
      lastError: session.lastError,
    };
  }

  private async resolveToken(
    session: RuntimeSession,
    userId: string,
  ): Promise<string> {
    const cached = session.contextTokens.get(userId);
    if (cached) return cached;
    const stored = await this.config.store.getContextToken(
      userId,
      session.credentialKey,
    );
    if (stored) {
      session.contextTokens.set(userId, stored);
      return stored;
    }
    throw new ContextTokenMissingError(userId);
  }

  private async resolveTypingTicket(
    session: RuntimeSession,
    userId: string,
  ): Promise<string | null> {
    const cached = session.typingTickets.get(userId);
    if (cached && cached.expiresAt > Date.now()) return cached.ticket;
    if (!session.api) return null;

    const config = await session.api.getConfig(userId);
    if (config.ret != null && config.ret !== 0) {
      throw new IlinkApiError("getconfig", config.ret, config.errmsg);
    }
    const ticket = config.typing_ticket?.trim();
    if (!ticket) return null;

    session.typingTickets.set(userId, {
      ticket,
      expiresAt: Date.now() + TYPING_TICKET_TTL_MS,
    });
    return ticket;
  }

  private pace(session: RuntimeSession): Promise<void> {
    const run = session.sendChain.then(async () => {
      const wait = Math.max(
        0,
        session.lastSend + this.config.sendPacingMs - Date.now(),
      );
      if (wait > 0) await delay(wait);
      session.lastSend = Date.now();
    });
    session.sendChain = run.catch(() => {});
    return run;
  }

  private outboundReceiptLifecycle(
    session: RuntimeSession,
  ): SendMessageLifecycle | undefined {
    const store = this.config.store;
    if (!store.prepareOutboundReceipt) return undefined;
    return {
      prepared: async ({ clientId, toUserId, partIndex }) => {
        await store.prepareOutboundReceipt!({
          credentialKey: session.credentialKey,
          clientId,
          toUserId,
          partIndex,
          preparedAt: Date.now(),
        });
      },
      settled: async ({ clientId, outcome, error }) => {
        if (!store.settleOutboundReceipt) return;
        try {
          await store.settleOutboundReceipt({
            credentialKey: session.credentialKey,
            clientId,
            state: outcome,
            settledAt: Date.now(),
            ...(error ? { error } : {}),
          });
        } catch (settleError) {
          // The prepared receipt remains matchable. Never turn a provider-
          // confirmed send into an application retry because settlement failed.
          this.log(`settleOutboundReceipt failed: ${errMessage(settleError)}`);
        }
      },
    };
  }

  async send(toUserId: string, content: Content): Promise<string> {
    const target = parseScopedUserAddress(toUserId);
    const session = target.credentialKey
      ? this.sessions.get(target.credentialKey)
      : this.onlyReadySession();
    if (!session?.api) {
      throw new Error(
        target.credentialKey
          ? `WeChat iLink session not ready for credential ${target.credentialKey}.`
          : "WeChat iLink target is not session-scoped and no single ready session exists.",
      );
    }

    await this.pace(session);
    try {
      return await deliverContent(
        session.api,
        target.userId,
        content,
        () => this.resolveToken(session, target.userId),
        this.outboundReceiptLifecycle(session),
      );
    } catch (err) {
      return this.rethrowSessionExpiry(session, err);
    }
  }

  async sendTyping(toUserId: string, state: TypingState): Promise<void> {
    const target = parseScopedUserAddress(toUserId);
    const session = target.credentialKey
      ? this.sessions.get(target.credentialKey)
      : this.onlyReadySession();
    if (!session?.api) {
      throw new Error(
        target.credentialKey
          ? `WeChat iLink session not ready for credential ${target.credentialKey}.`
          : "WeChat iLink target is not session-scoped and no single ready session exists.",
      );
    }

    await this.pace(session);
    try {
      const ticket = await this.resolveTypingTicket(session, target.userId);
      if (!ticket) return;

      await session.api.sendTyping({
        ilink_user_id: target.userId,
        to_user_id: target.userId,
        typing_ticket: ticket,
        command: state === "stop" ? 2 : 1,
      });
    } catch (err) {
      await this.rethrowSessionExpiry(session, err);
    }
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
    const sessions = [...this.sessions.values()].map((session) =>
      this.sessionSnapshot(session, now),
    );
    const ready = sessions.filter((session) => session.sessionState === "ready");
    const starting = sessions.filter(
      (session) => session.sessionState === "starting",
    );
    let sessionState: SessionState = "down";
    if (ready.length > 0) sessionState = "ready";
    else if (starting.length > 0) sessionState = "starting";
    else if (sessions.some((session) => session.sessionState === "expired")) {
      sessionState = "expired";
    }

    const ages = sessions
      .map((session) => session.cursorAgeMs)
      .filter((value): value is number => value != null);
    const polls = sessions
      .map((session) => session.lastPollAt)
      .filter((value): value is number => value != null);
    const lastError =
      sessions.find((session) => session.sessionState !== "ready" && session.lastError)
        ?.lastError ?? this.lastError;

    this.sessionState = sessionState;
    this.lastError = lastError;

    return {
      sessionState,
      cursorAgeMs: ages.length ? Math.min(...ages) : null,
      lastPollAt: polls.length ? Math.max(...polls) : null,
      consecutiveErrors: sessions.reduce(
        (max, session) => Math.max(max, session.consecutiveErrors),
        0,
      ),
      filterCounters: { ...this.filterCounters },
      pendingCount,
      lastError,
      sessions,
    };
  }
}
