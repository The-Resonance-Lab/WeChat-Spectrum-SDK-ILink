/**
 * A minimal in-process HTTP server that speaks enough of the iLink bot
 * protocol to drive the real ApiClient (and its P1/P2 patches) under test.
 *
 * Long-polls are "held" until a scripted update is queued or a short server
 * timeout elapses — mirroring production so the runtime's poll loop paces
 * itself instead of busy-spinning.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { GetConfigReq, SendTypingReq } from "../src/ilink/api/types.js";
import type {
  GetUpdatesResp,
  SendMessageReq,
} from "../src/index.js";

const SERVER_HOLD_MS = 120;

export interface FakeIlinkRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export class FakeIlinkServer {
  private server?: http.Server;
  private readonly updateQueue: GetUpdatesResp[] = [];

  /** Recorded sendmessage request bodies. */
  readonly sends: SendMessageReq[] = [];
  /** Every request as it arrived on the wire (for protocol metadata tests). */
  readonly requests: FakeIlinkRequest[] = [];
  /** Recorded getconfig request bodies. */
  readonly configs: GetConfigReq[] = [];
  /** Recorded sendtyping request bodies. */
  readonly typings: SendTypingReq[] = [];
  /** When nonzero, sendmessage responds with this `ret` (P1 path). */
  sendRet = 0;
  /** When nonzero, sendmessage responds with this `errcode` (P1 path). */
  sendErrcode = 0;
  /** When nonzero, getconfig responds with this `ret`. */
  configRet = 0;
  /** When nonzero, sendtyping responds with this `ret`. */
  typingRet = 0;
  /** When nonzero, sendtyping responds with this `errcode`. */
  typingErrcode = 0;
  /** Count of getUpdates requests served (for pacing assertions). */
  pollCount = 0;

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(0, "127.0.0.1", resolve),
    );
    const { port } = this.server!.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }

  /** Queue one getUpdates response to hand out on the next poll. */
  pushUpdate(resp: GetUpdatesResp): void {
    this.updateQueue.push(resp);
  }

  private async readBody(req: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }

  private json(res: http.ServerResponse, body: unknown): void {
    const s = JSON.stringify(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(s);
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = req.url ?? "";
    const body = await this.readBody(req);
    this.requests.push({
      method: req.method ?? "",
      url,
      headers: req.headers,
      body,
    });

    if (url.includes("getupdates")) {
      this.pollCount++;
      // Hold the long-poll until data is queued or the server timeout elapses.
      const deadline = Date.now() + SERVER_HOLD_MS;
      while (this.updateQueue.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const queued = this.updateQueue.shift();
      if (queued) {
        this.json(res, { ret: 0, longpolling_timeout_ms: 100, ...queued });
      } else {
        this.json(res, {
          ret: 0,
          msgs: [],
          get_updates_buf: "",
          longpolling_timeout_ms: 100,
        });
      }
      return;
    }

    if (url.includes("sendmessage")) {
      this.sends.push(JSON.parse(body) as SendMessageReq);
      this.json(res, {
        ret: this.sendRet,
        errcode: this.sendErrcode,
        errmsg: this.sendRet || this.sendErrcode ? "rejected" : "",
      });
      return;
    }

    if (url.includes("sendtyping")) {
      this.typings.push(JSON.parse(body) as SendTypingReq);
      this.json(res, {
        ret: this.typingRet,
        errcode: this.typingErrcode,
        errmsg: this.typingRet || this.typingErrcode ? "rejected" : "",
      });
      return;
    }

    if (url.includes("getconfig")) {
      this.configs.push(JSON.parse(body) as GetConfigReq);
      this.json(res, {
        ret: this.configRet,
        errmsg: this.configRet ? "rejected" : "",
        ...(this.configRet === 0 ? { typing_ticket: "ticket" } : {}),
      });
      return;
    }

    this.json(res, { ret: 0 });
  }
}
