/**
 * In-memory IlinkStateStore for examples and tests.
 *
 * NOT durable — every restart starts empty, so the crash-recovery guarantees
 * that depend on persistence do not apply. Production supplies a
 * database-backed store implementing the same interface.
 */
import type {
  ClaimBatch,
  ClaimResult,
  ClaimedMessage,
  IlinkCredentials,
  IlinkStateStore,
} from "./types.js";
import type { WeixinMessage } from "./ilink/index.js";

interface Row {
  message: WeixinMessage;
  acked: boolean;
}

export interface InMemoryStoreOptions {
  /** Seed credentials (skips the QR login step in examples). */
  credentials?: IlinkCredentials | null;
  /** Seed a resume cursor. */
  cursor?: string | null;
}

export class InMemoryIlinkStateStore implements IlinkStateStore {
  private credentials: IlinkCredentials | null;
  private cursor: string | null;
  private readonly rows = new Map<string, Row>();
  private readonly tokens = new Map<string, string>();

  constructor(opts: InMemoryStoreOptions = {}) {
    this.credentials = opts.credentials ?? null;
    this.cursor = opts.cursor ?? null;
  }

  async getCredentials(): Promise<IlinkCredentials | null> {
    return this.credentials;
  }

  async saveCredentials(creds: IlinkCredentials): Promise<void> {
    this.credentials = creds;
  }

  async getCursor(): Promise<string | null> {
    return this.cursor;
  }

  async claimBatch(batch: ClaimBatch): Promise<ClaimResult> {
    const freshKeys: string[] = [];
    for (const item of batch.accepted) {
      if (this.rows.has(item.key)) continue; // idempotent: absorb re-delivery
      this.rows.set(item.key, { message: item.message, acked: false });
      freshKeys.push(item.key);
    }
    for (const [userId, token] of Object.entries(batch.contextTokens)) {
      this.tokens.set(userId, token);
    }
    this.cursor = batch.cursor;
    return { freshKeys };
  }

  async listUnacked(limit: number, afterKey?: string): Promise<ClaimedMessage[]> {
    const out: ClaimedMessage[] = [];
    let started = afterKey == null;
    for (const [key, row] of this.rows) {
      // Map preserves insertion order; skip rows up to and including afterKey.
      if (!started) {
        if (key === afterKey) started = true;
        continue;
      }
      if (row.acked) continue;
      out.push({ key, message: row.message });
      if (out.length >= limit) break;
    }
    return out;
  }

  async ackDispatched(key: string): Promise<void> {
    const row = this.rows.get(key);
    if (row) row.acked = true;
  }

  async getContextToken(userId: string): Promise<string | null> {
    return this.tokens.get(userId) ?? null;
  }
}
