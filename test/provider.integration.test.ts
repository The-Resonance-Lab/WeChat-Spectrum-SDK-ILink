import { afterEach, describe, expect, it } from "vitest";
import { Spectrum, typing } from "@spectrum-ts/core";
import type { Content } from "@spectrum-ts/core";
import { InMemoryIlinkStateStore, wechatIlink } from "../src/index.js";
import { FakeIlinkServer } from "./fake-ilink-server.js";
import { userText, waitFor } from "./helpers.js";

let server: FakeIlinkServer;
let app: Awaited<ReturnType<typeof Spectrum>> | undefined;

afterEach(async () => {
  await app?.stop();
  app = undefined;
  await server?.stop();
});

function textOf(content: Content): string {
  return content.type === "text" ? content.text : "";
}

describe("wechatIlink provider (full Spectrum path)", () => {
  it("delivers inbound to app.messages, replies via space.send, and acks", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const store = new InMemoryIlinkStateStore({
      credentials: { botToken: "t", accountId: "bot@im.bot", baseUrl },
    });

    app = await Spectrum({
      providers: [wechatIlink.config({ store, lineRef: "wechat-test" })],
    });
    const application = app;

    const seen: string[] = [];
    const loop = (async () => {
      for await (const [space, message] of application.messages) {
        seen.push(textOf(message.content));
        if (/ping/i.test(textOf(message.content))) {
          await space.send("pong");
        }
        await wechatIlink(application).ackDispatched(message.id);
      }
    })();
    void loop;

    server.pushUpdate({ msgs: [userText("ping")], get_updates_buf: "c1" });

    await waitFor(() => server.sends.length >= 1);
    const sent = server.sends[0]!;
    expect(sent.msg?.to_user_id).toBe("u1");
    expect(sent.msg?.item_list?.[0]?.text_item?.text).toBe("pong");
    expect(seen).toContain("ping");

    // The message was acked, so nothing remains pending.
    expect(await store.listUnacked(10)).toHaveLength(0);
  });

  it("sends native iLink typing indicators through Spectrum typing content", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const store = new InMemoryIlinkStateStore({
      credentials: { botToken: "t", accountId: "bot@im.bot", baseUrl },
    });

    app = await Spectrum({
      providers: [wechatIlink.config({ store, lineRef: "wechat-test" })],
    });
    const application = app;

    const loop = (async () => {
      for await (const [space, message] of application.messages) {
        await space.send(typing("start"));
        await space.send(typing("stop"));
        await wechatIlink(application).ackDispatched(message.id);
      }
    })();
    void loop;

    server.pushUpdate({ msgs: [userText("hello")], get_updates_buf: "c1" });

    await waitFor(() => server.typings.length >= 2);
    expect(server.configs).toHaveLength(1);
    expect(server.configs[0]).toMatchObject({ ilink_user_id: "u1" });
    expect(server.typings).toHaveLength(2);
    expect(server.typings[0]).toMatchObject({
      ilink_user_id: "u1",
      to_user_id: "u1",
      typing_ticket: "ticket",
      command: 1,
    });
    expect(server.typings[1]).toMatchObject({
      ilink_user_id: "u1",
      to_user_id: "u1",
      typing_ticket: "ticket",
      command: 2,
    });
  });
});
