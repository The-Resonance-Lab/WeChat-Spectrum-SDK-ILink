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
  OutboundReceiptMatch,
  OutboundReceiptPreparation,
  OutboundReceiptSettlement,
} from "./types.js";
import type { WeixinMessage } from "./ilink/index.js";

interface Row {
  credentialKey: string;
  message: WeixinMessage;
  acked: boolean;
}

interface ReceiptRow extends OutboundReceiptPreparation {
  state: "prepared" | "sent" | "unknown" | "failed" | "matched";
  settledAt?: number;
  matchedAt?: number;
  providerMessageKey?: string;
  error?: string;
}

export interface InMemoryStoreOptions {
  /** Seed credentials (skips the QR login step in examples). */
  credentials?: IlinkCredentials | null;
  /** Seed a resume cursor. */
  cursor?: string | null;
}

export class InMemoryIlinkStateStore implements IlinkStateStore {
  private readonly credentials = new Map<string, IlinkCredentials>();
  private readonly cursors = new Map<string, string>();
  private readonly rows = new Map<string, Row>();
  private readonly tokens = new Map<string, string>();
  private readonly receipts = new Map<string, ReceiptRow>();

  constructor(opts: InMemoryStoreOptions = {}) {
    let seededKey = "default";
    if (opts.credentials) {
      seededKey = credentialKeyForCredentials(opts.credentials);
      this.credentials.set(seededKey, opts.credentials);
    }
    if (opts.cursor != null) {
      this.cursors.set(seededKey, opts.cursor);
    }
  }

  async getCredentials(): Promise<IlinkCredentials | null> {
    const rows = await this.listCredentials();
    return rows[0] ?? null;
  }

  async listCredentials(): Promise<IlinkCredentials[]> {
    return [...this.credentials.values()];
  }

  async saveCredentials(creds: IlinkCredentials): Promise<void> {
    this.credentials.set(credentialKeyForCredentials(creds), creds);
  }

  async markCredentialExpired(
    credentialKey: string,
    botToken: string,
  ): Promise<void> {
    const current = this.credentials.get(credentialKey);
    if (current?.botToken === botToken) this.credentials.delete(credentialKey);
  }

  async getCursor(credentialKey = "default"): Promise<string | null> {
    return this.cursors.get(credentialKey) ?? null;
  }

  async claimBatch(batch: ClaimBatch): Promise<ClaimResult> {
    const credentialKey = batch.credentialKey ?? "default";
    const freshKeys: string[] = [];
    for (const item of batch.accepted) {
      if (this.rows.has(item.key)) continue; // idempotent: absorb re-delivery
      this.rows.set(item.key, { credentialKey, message: item.message, acked: false });
      freshKeys.push(item.key);
    }
    for (const [userId, token] of Object.entries(batch.contextTokens)) {
      this.tokens.set(`${credentialKey}\0${userId}`, token);
    }
    this.cursors.set(credentialKey, batch.cursor);
    return { freshKeys };
  }

  async prepareOutboundReceipt(
    receipt: OutboundReceiptPreparation,
  ): Promise<void> {
    const key = receiptKey(receipt.credentialKey, receipt.clientId);
    if (this.receipts.has(key)) return;
    this.receipts.set(key, {
      ...receipt,
      state: "prepared",
    });
  }

  async settleOutboundReceipt(
    receipt: OutboundReceiptSettlement,
  ): Promise<void> {
    const key = receiptKey(receipt.credentialKey, receipt.clientId);
    const row = this.receipts.get(key);
    if (!row) return;
    // An echo may match while the provider request is still settling. Preserve
    // that stronger observation instead of regressing `matched` back to sent.
    if (row.state !== "matched") row.state = receipt.state;
    row.settledAt = receipt.settledAt;
    row.error = receipt.error;
  }

  async matchOutboundClientIds(
    credentialKey: string,
    clientIds: readonly string[],
  ): Promise<string[]> {
    return clientIds.filter((clientId) => {
      const row = this.receipts.get(receiptKey(credentialKey, clientId));
      return Boolean(row && row.state !== "failed");
    });
  }

  async markOutboundReceiptMatched(
    receipt: OutboundReceiptMatch,
  ): Promise<void> {
    const row = this.receipts.get(
      receiptKey(receipt.credentialKey, receipt.clientId),
    );
    if (!row || row.state === "failed") return;
    row.state = "matched";
    row.matchedAt = receipt.matchedAt;
    row.providerMessageKey = receipt.providerMessageKey;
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
      out.push({ credentialKey: row.credentialKey, key, message: row.message });
      if (out.length >= limit) break;
    }
    return out;
  }

  async ackDispatched(key: string): Promise<void> {
    const row = this.rows.get(key);
    if (row) row.acked = true;
  }

  async getContextToken(userId: string, credentialKey?: string): Promise<string | null> {
    if (credentialKey) return this.tokens.get(`${credentialKey}\0${userId}`) ?? null;
    const matches = [...this.tokens.entries()].filter(([key]) =>
      key.endsWith(`\0${userId}`),
    );
    return matches.length === 1 ? matches[0]![1] : null;
  }
}

function credentialKeyForCredentials(creds: IlinkCredentials): string {
  return creds.userId?.trim() || creds.accountId.trim() || "default";
}

function receiptKey(credentialKey: string, clientId: string): string {
  return `${credentialKey}\0${clientId}`;
}
