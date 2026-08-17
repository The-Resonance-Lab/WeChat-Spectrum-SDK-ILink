/**
 * Public types and configuration for the WeChat iLink Spectrum provider.
 */
import { z } from "zod";
import type { Content } from "@spectrum-ts/core";
import {
  DEFAULT_BOT_AGENT,
  DEFAULT_CHANNEL_VERSION,
  isValidChannelVersion,
} from "./ilink/api/client.js";
import type { WeixinMessage } from "./ilink/index.js";
import type { InboundProvenance } from "./filters.js";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Thrown by the send path when a message cannot be delivered because no
 * `context_token` is known for the target user (the iLink protocol requires a
 * token echoed from a prior inbound message).
 *
 * IMPORTANT: this is a plain `Error`, NOT `UnsupportedError`. Spectrum's core
 * *swallows* `UnsupportedError` thrown from a provider `send` (warn-and-skip),
 * which would silently drop the outbound. A plain error propagates to the
 * caller, letting a queue defer the job until the user next speaks.
 */
export class ContextTokenMissingError extends Error {
  readonly userId: string;
  constructor(userId: string) {
    super(
      `No context_token for user ${userId}. A reply requires a prior inbound message from them.`,
    );
    this.name = "ContextTokenMissingError";
    this.userId = userId;
  }
}

/** Thrown when the bot session has expired (iLink errcode -14). */
export class SessionExpiredError extends Error {
  constructor() {
    super("iLink bot session expired (-14). Re-login is required.");
    this.name = "SessionExpiredError";
  }
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/** The QR-login-issued session credential the caller must persist. */
export interface IlinkCredentials {
  /** Bearer token for the bot session. */
  botToken: string;
  /** Normalized bot account id (from `ilink_bot_id`, e.g. "hex-im-bot"). */
  accountId: string;
  /**
   * API base URL returned at login. MUST be re-applied when constructing the
   * client — the underlying ApiClient's baseUrl is readonly and login() does
   * not set it, so a missing baseUrl silently misroutes every request.
   */
  baseUrl?: string;
  /** The scanning user's id (informational). */
  userId?: string;
}

// ---------------------------------------------------------------------------
// State store (durability contract — the SDK owns no persistence itself)
// ---------------------------------------------------------------------------

/** A message the runtime accepted for dispatch (post-filter). */
export interface ClaimedMessage {
  /** iLink credential/session that claimed this message. */
  credentialKey?: string;
  /** Deterministic, sender-scoped dedupe key (also the Spectrum message id). */
  key: string;
  /** The raw protocol message. */
  message: WeixinMessage;
}

/** A message the filter chain dropped, recorded for observability. */
export interface FilteredMessage {
  key: string;
  reason: string;
  /** Raw protocol envelope for durable classifier audit/replay. */
  message?: WeixinMessage;
  /** Provenance decision that caused or preceded the content filter. */
  provenance?: InboundProvenance;
  /** Telemetry only; never changes the hard provenance verdict. */
  shadowBotRecipientDirection?: boolean;
}

export type OutboundReceiptState = "sent" | "unknown" | "failed";

/** Registered before provider I/O so an immediate echo cannot win a race. */
export interface OutboundReceiptPreparation {
  credentialKey: string;
  clientId: string;
  toUserId: string;
  partIndex: number;
  preparedAt: number;
}

/** Best-known result of one prepared outbound request. */
export interface OutboundReceiptSettlement {
  credentialKey: string;
  clientId: string;
  state: OutboundReceiptState;
  settledAt: number;
  error?: string;
}

/** Marks a receipt after its exact client id appears in an inbound poll. */
export interface OutboundReceiptMatch {
  credentialKey: string;
  clientId: string;
  providerMessageKey: string;
  matchedAt: number;
}

/** One poll's worth of durable state to commit atomically. */
export interface ClaimBatch {
  /** iLink credential/session that owns this cursor and context-token batch. */
  credentialKey?: string;
  /** Post-filter messages to persist as pending and then emit. */
  accepted: ClaimedMessage[];
  /** Dropped messages, for skip-reason counters. */
  filtered: FilteredMessage[];
  /** The new sync cursor (`get_updates_buf`) for this poll. */
  cursor: string;
  /** `from_user_id -> context_token` observed in this batch. */
  contextTokens: Record<string, string>;
}

/** Result of a claim: which accepted keys are new (to be emitted now). */
export interface ClaimResult {
  /** Keys that were newly persisted (emit these). Excludes already-seen keys. */
  freshKeys: string[];
}

/**
 * Durable state for the iLink provider. The iLink client is stateless by
 * design; ALL persistence lives behind this interface. The SDK ships an
 * in-memory implementation for examples/tests; production supplies a
 * database-backed one.
 *
 * The critical contract: `claimBatch` MUST durably commit messages + tokens +
 * cursor together, BEFORE the runtime emits into Spectrum — because a
 * Spectrum provider's emit is fire-and-forget past the broadcast boundary and
 * gives no signal that a message was processed. Emit is "handed to the app",
 * never "the app is done with it".
 */
export interface IlinkStateStore {
  getCredentials(): Promise<IlinkCredentials | null>;
  /**
   * Load every active credential for this line. Stores that do not implement
   * this remain backward compatible: the runtime falls back to getCredentials().
   */
  listCredentials?(): Promise<IlinkCredentials[]>;
  saveCredentials(creds: IlinkCredentials): Promise<void>;
  /**
   * Optional CAS-style expiry hook. Called when iLink returns stale-token
   * `-14`; implementations should only revoke the row if `botToken` still
   * matches so an older dying poller cannot revoke a freshly scanned token.
   */
  markCredentialExpired?(credentialKey: string, botToken: string): Promise<void>;

  /** Load the persisted sync cursor, or null to start fresh. */
  getCursor(credentialKey?: string): Promise<string | null>;

  /**
   * Atomically persist a batch (messages as `pending` + context tokens +
   * cursor) and report which accepted keys are new. Idempotent on `key`:
   * re-claiming an already-seen key is a no-op that leaves it out of
   * `freshKeys` (this is what absorbs server re-delivery after a stale-cursor
   * restart).
   */
  claimBatch(batch: ClaimBatch): Promise<ClaimResult>;

  /**
   * Optional durable outbound provenance hooks. A production store should
   * register before network I/O, then retain sent/unknown receipts long enough
   * for restart-safe exact matching. Preparation errors abort the send.
   */
  prepareOutboundReceipt?(receipt: OutboundReceiptPreparation): Promise<void>;
  settleOutboundReceipt?(receipt: OutboundReceiptSettlement): Promise<void>;
  /**
   * Return the exact client ids already registered for this credential. The
   * lookup is non-consuming and must exclude definitely failed attempts.
   */
  matchOutboundClientIds?(
    credentialKey: string,
    clientIds: readonly string[],
  ): Promise<string[]>;
  /** Best-effort observability update after the filtered row is durable. */
  markOutboundReceiptMatched?(receipt: OutboundReceiptMatch): Promise<void>;

  /**
   * Messages claimed but not yet acked as dispatched (restart sweep source),
   * in insertion order. `afterKey`, when given, returns only rows that come
   * after that key — so the sweep can page through a backlog larger than
   * `limit` (and past a poison head that never acks) instead of re-reading the
   * same first page forever.
   */
  listUnacked(limit: number, afterKey?: string): Promise<ClaimedMessage[]>;

  /** Mark a message durably dispatched (called out-of-band by the app). */
  ackDispatched(key: string): Promise<void>;

  /** Resolve a durable context token for a user (send-path fallback). */
  getContextToken(userId: string, credentialKey?: string): Promise<string | null>;

  /**
   * Optional single-consumer fence. When provided, the runtime calls it before
   * polling and awaits the returned release on shutdown. A DB-backed store
   * returns after acquiring an advisory lock (blocking a second instance).
   */
  acquireExclusive?(): Promise<() => Promise<void>>;
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export type SessionState = "starting" | "ready" | "down" | "expired";

export interface IlinkSessionHealth {
  credentialKey: string;
  accountId: string;
  userId: string | null;
  sessionState: SessionState;
  cursorAgeMs: number | null;
  lastPollAt: number | null;
  consecutiveErrors: number;
  lastError: string | null;
}

/** A point-in-time view of provider health, surfaced via the instance action. */
export interface HealthSnapshot {
  sessionState: SessionState;
  /** ms since the last real server response, or null if none yet. */
  cursorAgeMs: number | null;
  lastPollAt: number | null;
  consecutiveErrors: number;
  /** skip-reason -> count since start. */
  filterCounters: Record<string, number>;
  /** Rows claimed but not yet acked. */
  pendingCount: number;
  lastError: string | null;
  /** Per-credential health when the store exposes multiple sessions. */
  sessions?: IlinkSessionHealth[];
}

// ---------------------------------------------------------------------------
// Inbound record (what the provider emits into Spectrum)
// ---------------------------------------------------------------------------

/** The provider's inbound message shape (core fields + iLink extras). */
export interface IlinkInbound {
  id: string;
  content: Content;
  sender: { id: string };
  space: { id: string; lineRef: string; credentialKey?: string };
  timestamp: Date;
  fromUserId: string;
  credentialKey?: string;
  msgType: number;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Config for the WeChat iLink provider. A `store` is required (it owns all
 * durability); everything else has a sensible default.
 */
export const wechatIlinkConfigSchema = z.object({
  /** Durable state store. Required — the client persists nothing itself. */
  store: z.custom<IlinkStateStore>((v) => v != null && typeof v === "object", {
    message: "store (IlinkStateStore) is required",
  }),
  /**
   * Routing key stamped on every space, so the host's routing/heartbeat keys
   * stay stable. NEVER derive this from the bot accountId.
   */
  lineRef: z.string().default("wechat"),
  /** Base URL override (else taken from stored credentials / client default). */
  baseUrl: z.string().url().optional(),
  /** CDN base URL override for media up/download. */
  cdnBaseUrl: z.string().url().optional(),
  /**
   * Tencent connector compatibility version advertised on the wire. Keep this
   * aligned with a supported official connector release.
   */
  channelVersion: z
    .string()
    .trim()
    .refine(isValidChannelVersion, {
      message: "channelVersion must be X.Y.Z with components from 0 to 255",
    })
    .default(DEFAULT_CHANNEL_VERSION),
  /** Upstream app identity for Tencent-side observability. */
  botAgent: z.string().trim().min(1).max(256).default(DEFAULT_BOT_AGENT),
  /** Long-poll timeout hint (server may steer it). */
  longPollTimeoutMs: z.number().int().positive().default(35_000),
  /**
   * Shadow mode: claim into the store but never emit into Spectrum and never
   * send. Used to validate capture on a live line before cutover.
   */
  shadow: z.boolean().default(false),
  /** Minimum spacing between outbound sends, in ms (anti-flood). */
  sendPacingMs: z.number().int().nonnegative().default(700),
  /**
   * Treat the session as stale (health `down`) after this long without a real
   * server response. Default 180s: a healthy idle line only answers ~every 35s
   * and one backoff cycle is routine, so a tighter bound false-alarms.
   */
  stalenessMs: z.number().int().positive().default(180_000),
  /** Media download timeout, in ms. */
  mediaTimeoutMs: z.number().int().positive().default(30_000),
  /** Max inbound media size to materialize, in bytes. */
  maxMediaBytes: z
    .number()
    .int()
    .positive()
    .default(25 * 1024 * 1024),
  /**
   * Re-emit not-yet-acked claimed rows every N ms (safety net for a wedged but
   * alive consumer). 0 disables periodic re-emit; a startup sweep always runs.
   */
  reemitUnackedMs: z.number().int().nonnegative().default(0),
  /** Consecutive claim/emit failures before marking the session `down`. */
  wedgeThreshold: z.number().int().positive().default(10),
  /** How often to re-check the store for credentials while degraded, in ms. */
  credentialPollMs: z.number().int().positive().default(60_000),
});

export type WeChatIlinkConfig = z.infer<typeof wechatIlinkConfigSchema>;
export type WeChatIlinkConfigInput = z.input<typeof wechatIlinkConfigSchema>;
