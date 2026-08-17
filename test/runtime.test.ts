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
    credentials: {
      botToken: "t",
      accountId: "bot@im.bot",
      baseUrl,
      userId: "scanner-a",
    },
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
  it("forwards configured connector identity to the poll client", async () => {
    const { server } = await boot({
      channelVersion: "3.7.9",
      botAgent: "Example/1.0.0",
    });

    await waitFor(() => server.pollCount > 0);
    const request = server.requests.find((candidate) =>
      candidate.url.includes("getupdates"),
    );
    expect(request?.headers["ilink-app-clientversion"]).toBe("198409");
    expect(JSON.parse(request?.body ?? "{}").base_info).toEqual({
      channel_version: "3.7.9",
      bot_agent: "Example/1.0.0",
    });
  });

  it("emits a claimed user message with the right shape, then acks", async () => {
    const { server, store, runtime, records } = await boot();
    server.pushUpdate({ msgs: [userText("hello")], get_updates_buf: "c1" });

    await waitFor(() => records.length === 1);
    const rec = records[0]!;
    expect(rec.content).toMatchObject({ type: "text", text: "hello" });
    expect(rec.sender.id).toBe("ilink:c2Nhbm5lci1h:dTE");
    expect(rec.space.id).toBe("ilink:c2Nhbm5lci1h:dTE");
    expect(rec.space.lineRef).toBe("wechat-test");
    expect(rec.space.credentialKey).toBe("scanner-a");
    expect(rec.fromUserId).toBe("u1");
    expect(rec.credentialKey).toBe("scanner-a");
    expect(rec.id).toMatch(/^ilink:c2Nhbm5lci1h:u1:s:/);
    expect(await store.getContextToken("u1", "scanner-a")).toBe("ctx-u1");

    await runtime.ackDispatched(rec.id);
    expect(await store.listUnacked(10)).toHaveLength(0);

    const health = await runtime.healthSnapshot();
    expect(health.sessionState).toBe("ready");
  });

  it("accepts a real scanner message when from_user_id equals the credential", async () => {
    const { server, records } = await boot();
    server.pushUpdate({
      msgs: [
        userText("manual scanner message", {
          from_user_id: "scanner-a",
          context_token: "ctx-scanner",
        }),
      ],
      get_updates_buf: "scanner-1",
    });

    await waitFor(() => records.length === 1);
    expect(records[0]!.fromUserId).toBe("scanner-a");
    expect(records[0]!.content).toMatchObject({ text: "manual scanner message" });
  });

  it("drops an ambiguous timeout receipt when its USER-shaped echo arrives", async () => {
    const { server, store, runtime, records } = await boot();
    await store.prepareOutboundReceipt({
      credentialKey: "scanner-a",
      clientId: "echo-client-1",
      toUserId: "scanner-a",
      partIndex: 0,
      preparedAt: Date.now(),
    });
    await store.settleOutboundReceipt({
      credentialKey: "scanner-a",
      clientId: "echo-client-1",
      state: "unknown",
      settledAt: Date.now(),
    });

    server.pushUpdate({
      msgs: [userText("echo", { client_id: "echo-client-1" })],
      get_updates_buf: "echo-1",
    });
    await waitFor(async () => (await store.getCursor("scanner-a")) === "echo-1");
    expect(records).toHaveLength(0);
    expect(await store.getContextToken("u1", "scanner-a")).toBeNull();
    expect((await runtime.healthSnapshot()).filterCounters).toMatchObject({
      outbound_echo_exact: 1,
    });
    expect(
      await store.matchOutboundClientIds("scanner-a", ["echo-client-1"]),
    ).toEqual(["echo-client-1"]);
  });

  it("scopes exact outbound receipts to one credential", async () => {
    const { server, store, records } = await boot();
    await store.prepareOutboundReceipt({
      credentialKey: "scanner-b",
      clientId: "shared-client",
      toUserId: "scanner-b",
      partIndex: 0,
      preparedAt: Date.now(),
    });
    server.pushUpdate({
      msgs: [userText("belongs to scanner-a", { client_id: "shared-client" })],
      get_updates_buf: "scope-1",
    });
    await waitFor(() => records.length === 1);
    expect(records[0]!.content).toMatchObject({ text: "belongs to scanner-a" });
  });

  it("does not emit or advance past a configured receipt lookup failure", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const store = new InMemoryIlinkStateStore({
      credentials: {
        botToken: "t",
        accountId: "bot@im.bot",
        baseUrl,
        userId: "scanner-a",
      },
    });
    const match = store.matchOutboundClientIds.bind(store);
    let failLookup = true;
    store.matchOutboundClientIds = async (...args) => {
      if (failLookup) {
        failLookup = false;
        throw new Error("receipt lookup unavailable");
      }
      return match(...args);
    };
    runtime = new IlinkRuntime(config(store));
    const { emit, records } = collectingEmit();
    runtime.start(emit, () => {});

    const redelivered = userText("retry safely", { client_id: "retry-client" });
    server.pushUpdate({ msgs: [redelivered], get_updates_buf: "retry-1" });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(records).toHaveLength(0);
    expect(await store.getCursor("scanner-a")).not.toBe("retry-1");

    // Simulate the provider replaying from the stale cursor after the retry delay.
    server.pushUpdate({ msgs: [redelivered], get_updates_buf: "retry-1" });
    await waitFor(() => records.length === 1, { timeoutMs: 5000 });
    expect(records[0]!.content).toMatchObject({ text: "retry safely" });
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
      credentials: {
        botToken: "t",
        accountId: "bot@im.bot",
        baseUrl,
        userId: "scanner-a",
      },
    });
    // Simulate a prior process that claimed a message but crashed before ack.
    await store.claimBatch({
      credentialKey: "scanner-a",
      accepted: [
        {
          credentialKey: "scanner-a",
          key: "ilink:c2Nhbm5lci1h:u9:s:1",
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

  it("retires a claimed exact echo during startup recovery", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const store = new InMemoryIlinkStateStore({
      credentials: {
        botToken: "t",
        accountId: "bot@im.bot",
        baseUrl,
        userId: "scanner-a",
      },
    });
    await store.prepareOutboundReceipt({
      credentialKey: "scanner-a",
      clientId: "recovery-echo",
      toUserId: "scanner-a",
      partIndex: 0,
      preparedAt: Date.now(),
    });
    await store.claimBatch({
      credentialKey: "scanner-a",
      accepted: [
        {
          credentialKey: "scanner-a",
          key: "ilink:c2Nhbm5lci1h:u9:s:2",
          message: userText("old echo", {
            from_user_id: "scanner-a",
            client_id: "recovery-echo",
            seq: 2,
          }),
        },
      ],
      filtered: [],
      cursor: "c",
      contextTokens: {},
    });

    runtime = new IlinkRuntime(config(store));
    const { emit, records } = collectingEmit();
    runtime.start(emit, () => {});
    await waitFor(async () => (await store.listUnacked(10)).length === 0);
    expect(records).toHaveLength(0);
  });

  it("shadow mode claims but never emits", async () => {
    const { server, store, records } = await boot({ shadow: true });
    server.pushUpdate({ msgs: [userText("shadowed")], get_updates_buf: "s1" });
    // The batch is claimed (token persisted) but nothing is emitted.
    await waitFor(
      async () => (await store.getContextToken("u1", "scanner-a")) === "ctx-u1",
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(records).toHaveLength(0);
    expect(await store.listUnacked(10)).toHaveLength(1);
  });

  it("surfaces a server-rejected send (P1: ret != 0 throws IlinkApiError)", async () => {
    const { server, store, runtime, records } = await boot();
    server.pushUpdate({ msgs: [userText("seed")], get_updates_buf: "c1" });
    await waitFor(() => records.length === 1); // seeds the context token for u1

    server.sendRet = -5;
    await expect(
      runtime.send("u1", { type: "text", text: "reply" } as never),
    ).rejects.toMatchObject({ name: "IlinkApiError" });
    const rejectedId = server.sends.at(-1)?.msg?.client_id;
    expect(rejectedId).toBeTruthy();
    expect(
      await store.matchOutboundClientIds("scanner-a", [rejectedId!]),
    ).toEqual([]);
  });

  it("registers a successful outbound client id as a durable receipt", async () => {
    const { server, store, runtime, records } = await boot();
    server.pushUpdate({ msgs: [userText("seed")], get_updates_buf: "seed-send" });
    await waitFor(() => records.length === 1);
    const clientId = await runtime.send("u1", {
      type: "text",
      text: "reply",
    } as never);
    expect(
      await store.matchOutboundClientIds("scanner-a", [clientId]),
    ).toEqual([clientId]);
  });

  it("on session expiry (-14) waits for a fresh token, then resumes", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const store = new InMemoryIlinkStateStore({
      credentials: {
        botToken: "dead",
        accountId: "bot@im.bot",
        baseUrl,
        userId: "scanner-a",
      },
    });
    runtime = new IlinkRuntime(config(store, { credentialPollMs: 50 }));
    const { emit, records } = collectingEmit();
    runtime.start(emit, () => {});

    // Server reports the session is dead.
    server.pushUpdate({ errcode: -14 });
    await waitFor(async () => (await runtime!.healthSnapshot()).sessionState === "expired");
    await waitFor(async () => (await store.listCredentials()).length === 0);

    // It must not keep hammering the dead token; new inbound is ignored until
    // a fresh credential appears.
    server.pushUpdate({ msgs: [userText("ignored")], get_updates_buf: "x" });
    await new Promise((r) => setTimeout(r, 200));
    expect(records).toHaveLength(0);

    // Operator re-logs-in: a new token lands in the store.
    await store.saveCredentials({
      botToken: "fresh",
      accountId: "bot@im.bot",
      baseUrl,
      userId: "scanner-a",
    });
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

  it("revokes credentials when outbound send discovers session expiry", async () => {
    const { server, store, runtime, records } = await boot();
    server.pushUpdate({ msgs: [userText("seed")], get_updates_buf: "c1" });
    await waitFor(() => records.length === 1); // seeds the context token for u1

    server.sendRet = -14;
    await expect(
      runtime.send("u1", { type: "text", text: "reply" } as never),
    ).rejects.toMatchObject({ name: "SessionExpiredError" });
    expect(await store.listCredentials()).toHaveLength(0);
    expect((await runtime.healthSnapshot()).sessionState).toBe("expired");
  });

  it("revokes credentials when getconfig discovers typing session expiry", async () => {
    const { server, store, runtime } = await boot();
    await waitFor(async () => (await runtime.healthSnapshot()).sessionState === "ready");

    server.configRet = -14;
    await expect(runtime.sendTyping("u1", "start")).rejects.toMatchObject({
      name: "SessionExpiredError",
    });
    expect(await store.listCredentials()).toHaveLength(0);
    expect((await runtime.healthSnapshot()).sessionState).toBe("expired");
  });

  it("revokes credentials when sendtyping discovers session expiry", async () => {
    const { server, store, runtime } = await boot();
    await waitFor(async () => (await runtime.healthSnapshot()).sessionState === "ready");

    server.typingRet = -14;
    await expect(runtime.sendTyping("u1", "start")).rejects.toMatchObject({
      name: "SessionExpiredError",
    });
    expect(await store.listCredentials()).toHaveLength(0);
    expect((await runtime.healthSnapshot()).sessionState).toBe("expired");
  });

  it("throws ContextTokenMissingError when replying to an unknown user", async () => {
    const { runtime } = await boot();
    await waitFor(async () => (await runtime.healthSnapshot()).sessionState === "ready");
    await expect(
      runtime.send("nobody", { type: "text", text: "hi" } as never),
    ).rejects.toMatchObject({ name: "ContextTokenMissingError" });
  });

  it("sweeps a backlog larger than one page on startup (keyset pagination)", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const store = new InMemoryIlinkStateStore({
      credentials: {
        botToken: "t",
        accountId: "bot@im.bot",
        baseUrl,
        userId: "scanner-a",
      },
    });
    // Pre-claim 450 unacked rows — more than the 200-row page size.
    const accepted = Array.from({ length: 450 }, (_, i) => ({
      credentialKey: "scanner-a",
      key: `ilink:c2Nhbm5lci1h:u:s:${i}`,
      message: userText(`m${i}`, { from_user_id: "u", seq: i }),
    }));
    await store.claimBatch({
      credentialKey: "scanner-a",
      accepted,
      filtered: [],
      cursor: "c",
      contextTokens: {},
    });

    runtime = new IlinkRuntime(config(store));
    const { emit, records } = collectingEmit();
    runtime.start(emit, () => {});

    // All 450 must be re-emitted, not just the first page.
    await waitFor(() => records.length === 450, { timeoutMs: 8000 });
    expect(new Set(records.map((r) => r.id)).size).toBe(450);
  });

  it("keeps scanner sessions separate and rejects ambiguous unscoped sends", async () => {
    const { baseUrl, server, store, runtime } = await boot({ credentialPollMs: 50 });
    await store.saveCredentials({
      botToken: "t2",
      accountId: "bot2@im.bot",
      baseUrl,
      userId: "scanner-b",
    });

    await waitFor(async () => {
      const sessions = (await runtime.healthSnapshot()).sessions ?? [];
      return (
        sessions.length === 2 &&
        sessions.every((session) => session.sessionState === "ready")
      );
    });

    await expect(
      runtime.send("u1", { type: "text", text: "ambiguous" } as never),
    ).rejects.toThrow(/not session-scoped/);

    await store.claimBatch({
      credentialKey: "scanner-b",
      accepted: [],
      filtered: [],
      cursor: "b",
      contextTokens: { u1: "ctx-b" },
    });

    await runtime.send("ilink:c2Nhbm5lci1i:dTE", {
      type: "text",
      text: "scoped",
    } as never);

    expect(server.sends.at(-1)?.msg?.to_user_id).toBe("u1");
    expect(server.sends.at(-1)?.msg?.context_token).toBe("ctx-b");
  });
});
