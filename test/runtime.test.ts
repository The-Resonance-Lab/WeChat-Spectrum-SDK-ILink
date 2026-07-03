import { afterEach, describe, expect, it } from "vitest";
import {
  IlinkRuntime,
  InMemoryIlinkStateStore,
  MessageState,
  MessageType,
} from "../src/index.js";
import { FakeIlinkServer } from "./fake-ilink-server.js";
import { collectingEmit, config, userText, waitFor } from "./helpers.js";

let server: FakeIlinkServer;
let runtime: IlinkRuntime | undefined;

async function boot(
  overrides: Parameters<typeof config>[1] = {},
): Promise<{
  server: FakeIlinkServer;
  store: InMemoryIlinkStateStore;
  runtime: IlinkRuntime;
  records: ReturnType<typeof collectingEmit>["records"];
  baseUrl: string;
}> {
  server = new FakeIlinkServer();
  const baseUrl = await server.start();
  const store = new InMemoryIlinkStateStore({
    credentials: { botToken: "t", accountId: "bot@im.bot", baseUrl },
  });
  runtime = new IlinkRuntime(config(store, overrides));
  const { emit, records } = collectingEmit();
  runtime.start(emit, () => {});
  return { server, store, runtime, records, baseUrl };
}

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  await server?.stop();
});

describe("IlinkRuntime", () => {
  it("emits a claimed user message with the right shape, then acks", async () => {
    const { server, store, runtime, records } = await boot();
    server.pushUpdate({ msgs: [userText("hello")], get_updates_buf: "c1" });

    await waitFor(() => records.length === 1);
    const rec = records[0]!;
    expect(rec.content).toMatchObject({ type: "text", text: "hello" });
    expect(rec.sender.id).toBe("u1");
    expect(rec.space.lineRef).toBe("wechat-test");
    expect(rec.id).toMatch(/^ilink:u1:s:/);
    expect(await store.getContextToken("u1")).toBe("ctx-u1");

    await runtime.ackDispatched(rec.id);
    expect(await store.listUnacked(10)).toHaveLength(0);

    const health = await runtime.healthSnapshot();
    expect(health.sessionState).toBe("ready");
  });

  it("filters bot echoes, partials, and groups; counts the reasons", async () => {
    const { server, runtime, records } = await boot();
    server.pushUpdate({
      msgs: [
        userText("bot", { message_type: MessageType.BOT, seq: 601 }),
        userText("partial", { message_state: MessageState.GENERATING, seq: 602 }),
        userText("grp", { group_id: "g@chatroom", seq: 603 }),
        userText("valid", { seq: 604 }),
      ],
      get_updates_buf: "c2",
    });

    await waitFor(() => records.length === 1);
    expect(records[0]!.content).toMatchObject({ text: "valid" });

    const health = await runtime.healthSnapshot();
    expect(health.filterCounters).toMatchObject({
      self_or_bot: 1,
      partial: 1,
      group_unsupported: 1,
    });
  });

  it("dedupes a redelivered message (stale-cursor replay is absorbed)", async () => {
    const { server, records } = await boot();
    const dup = userText("dup", { seq: 500 });
    server.pushUpdate({ msgs: [dup], get_updates_buf: "a" });
    await waitFor(() => records.length === 1);
    // Server redelivers the identical message (e.g. after a stale-cursor restart).
    server.pushUpdate({ msgs: [dup], get_updates_buf: "a" });
    // Give the loop time to poll again and drop the duplicate.
    await new Promise((r) => setTimeout(r, 400));
    expect(records).toHaveLength(1);
  });

  it("re-emits claimed-but-unacked rows on startup (crash recovery)", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const store = new InMemoryIlinkStateStore({
      credentials: { botToken: "t", accountId: "bot@im.bot", baseUrl },
    });
    // Simulate a prior process that claimed a message but crashed before ack.
    await store.claimBatch({
      accepted: [
        {
          key: "ilink:u9:s:1",
          message: userText("recovered", { from_user_id: "u9", seq: 1 }),
        },
      ],
      filtered: [],
      cursor: "c",
      contextTokens: {},
    });

    runtime = new IlinkRuntime(config(store));
    const { emit, records } = collectingEmit();
    runtime.start(emit, () => {});

    await waitFor(() => records.length === 1);
    expect(records[0]!.content).toMatchObject({ text: "recovered" });
  });

  it("shadow mode claims but never emits", async () => {
    const { server, store, records } = await boot({ shadow: true });
    server.pushUpdate({ msgs: [userText("shadowed")], get_updates_buf: "s1" });
    // The batch is claimed (token persisted) but nothing is emitted.
    await waitFor(async () => (await store.getContextToken("u1")) === "ctx-u1");
    await new Promise((r) => setTimeout(r, 150));
    expect(records).toHaveLength(0);
    expect(await store.listUnacked(10)).toHaveLength(1);
  });

  it("surfaces a server-rejected send (P1: ret != 0 throws IlinkApiError)", async () => {
    const { server, runtime, records } = await boot();
    server.pushUpdate({ msgs: [userText("seed")], get_updates_buf: "c1" });
    await waitFor(() => records.length === 1); // seeds the context token for u1

    server.sendRet = -5;
    await expect(
      runtime.send("u1", { type: "text", text: "reply" } as never),
    ).rejects.toMatchObject({ name: "IlinkApiError" });
  });

  it("on session expiry (-14) waits for a fresh token, then resumes", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const store = new InMemoryIlinkStateStore({
      credentials: { botToken: "dead", accountId: "bot@im.bot", baseUrl },
    });
    runtime = new IlinkRuntime(config(store, { credentialPollMs: 50 }));
    const { emit, records } = collectingEmit();
    runtime.start(emit, () => {});

    // Server reports the session is dead.
    server.pushUpdate({ errcode: -14 });
    await waitFor(async () => (await runtime!.healthSnapshot()).sessionState === "expired");

    // It must not keep hammering the dead token; new inbound is ignored until
    // a fresh credential appears.
    server.pushUpdate({ msgs: [userText("ignored")], get_updates_buf: "x" });
    await new Promise((r) => setTimeout(r, 200));
    expect(records).toHaveLength(0);

    // Operator re-logs-in: a new token lands in the store.
    await store.saveCredentials({ botToken: "fresh", accountId: "bot@im.bot", baseUrl });
    server.pushUpdate({ msgs: [userText("after-relogin")], get_updates_buf: "y" });
    await waitFor(
      () =>
        records.some(
          (r) => (r.content as { text?: string }).text === "after-relogin",
        ),
      { timeoutMs: 6000 },
    );
    expect((await runtime.healthSnapshot()).sessionState).toBe("ready");
  });

  it("throws ContextTokenMissingError when replying to an unknown user", async () => {
    const { server, runtime } = await boot();
    await waitFor(() => server.pollCount >= 1); // ensures the client is constructed
    await expect(
      runtime.send("nobody", { type: "text", text: "hi" } as never),
    ).rejects.toMatchObject({ name: "ContextTokenMissingError" });
  });

  it("sweeps a backlog larger than one page on startup (keyset pagination)", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const store = new InMemoryIlinkStateStore({
      credentials: { botToken: "t", accountId: "bot@im.bot", baseUrl },
    });
    // Pre-claim 450 unacked rows — more than the 200-row page size.
    const accepted = Array.from({ length: 450 }, (_, i) => ({
      key: `ilink:u:s:${i}`,
      message: userText(`m${i}`, { from_user_id: "u", seq: i }),
    }));
    await store.claimBatch({ accepted, filtered: [], cursor: "c", contextTokens: {} });

    runtime = new IlinkRuntime(config(store));
    const { emit, records } = collectingEmit();
    runtime.start(emit, () => {});

    // All 450 must be re-emitted, not just the first page.
    await waitFor(() => records.length === 450, { timeoutMs: 8000 });
    expect(new Set(records.map((r) => r.id)).size).toBe(450);
  });
});
