/**
 * A file-backed IlinkStateStore for the examples.
 *
 * Everything (credentials, cursor, claimed-message ledger, context tokens) is
 * kept in one JSON file and rewritten on each mutation. This is deliberately
 * simple — a production store would use a database with atomic transactions —
 * but it exercises the exact same interface the provider depends on, including
 * crash recovery (unacked rows survive a restart) and cursor resume.
 */
import fs from "node:fs";
import path from "node:path";
import type {
  ClaimBatch,
  ClaimResult,
  ClaimedMessage,
  IlinkCredentials,
  IlinkStateStore,
  WeixinMessage,
} from "../src/index.js";

interface Persisted {
  credentials: IlinkCredentials | null;
  cursor: string | null;
  rows: Record<string, { message: WeixinMessage; acked: boolean }>;
  tokens: Record<string, string>;
}

export class FileStore implements IlinkStateStore {
  private readonly file: string;
  private state: Persisted;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "state.json");
    this.state = this.load();
  }

  private load(): Persisted {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")) as Persisted;
    } catch {
      return { credentials: null, cursor: null, rows: {}, tokens: {} };
    }
  }

  private flush(): void {
    fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2), "utf8");
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      /* best-effort */
    }
  }

  async getCredentials(): Promise<IlinkCredentials | null> {
    return this.state.credentials;
  }

  async saveCredentials(creds: IlinkCredentials): Promise<void> {
    this.state.credentials = creds;
    this.flush();
  }

  async getCursor(): Promise<string | null> {
    return this.state.cursor;
  }

  async claimBatch(batch: ClaimBatch): Promise<ClaimResult> {
    const freshKeys: string[] = [];
    for (const item of batch.accepted) {
      if (this.state.rows[item.key]) continue;
      this.state.rows[item.key] = { message: item.message, acked: false };
      freshKeys.push(item.key);
    }
    Object.assign(this.state.tokens, batch.contextTokens);
    this.state.cursor = batch.cursor;
    this.flush();
    return { freshKeys };
  }

  async listUnacked(limit: number, afterKey?: string): Promise<ClaimedMessage[]> {
    const out: ClaimedMessage[] = [];
    let started = afterKey == null;
    // Object preserves insertion order for our string (non-integer) keys.
    for (const [key, row] of Object.entries(this.state.rows)) {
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
    const row = this.state.rows[key];
    if (row) {
      row.acked = true;
      this.flush();
    }
  }

  async getContextToken(userId: string): Promise<string | null> {
    return this.state.tokens[userId] ?? null;
  }
}
