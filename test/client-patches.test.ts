import { afterEach, describe, expect, it } from "vitest";
import {
  ApiClient,
  DEFAULT_BOT_AGENT,
  DEFAULT_CHANNEL_VERSION,
  wechatIlinkConfigSchema,
} from "../src/index.js";
import { FakeIlinkServer } from "./fake-ilink-server.js";

let server: FakeIlinkServer;

afterEach(async () => {
  await server?.stop();
});

describe("embedded client patches", () => {
  it("P1: sendMessage throws on a non-zero errcode even when ret is 0", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const api = new ApiClient({ baseUrl, token: "t" });

    // ret == 0 but errcode set (e.g. -14 session expiry) — must be rejected.
    server.sendRet = 0;
    server.sendErrcode = -14;
    await expect(
      api.sendMessage({ msg: { to_user_id: "u", context_token: "c" } }),
    ).rejects.toMatchObject({ name: "IlinkApiError" });
  });

  it("P3: requests succeed without a manual Content-Length header", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const api = new ApiClient({ baseUrl, token: "t" });
    const resp = await api.getUpdates("", 2000);
    expect(resp.ret).toBe(0);
  });

  it("advertises the current connector identity on every API request", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const api = new ApiClient({ baseUrl, token: "t" });

    await api.getUpdates("", 2000);
    await api.sendMessage({ msg: { to_user_id: "u", context_token: "c" } });
    await api.getUploadUrl({ to_user_id: "u" });
    await api.getConfig("u", "c");
    await api.sendTyping({ ilink_user_id: "u", typing_ticket: "ticket" });
    await api.getQRCode();
    await api.pollQRCodeStatus("qr");

    expect(server.requests).toHaveLength(7);
    for (const request of server.requests) {
      expect(request.headers["ilink-app-id"]).toBe("bot");
      expect(request.headers["ilink-app-clientversion"]).toBe("132102");
    }

    for (const request of server.requests.slice(0, 5)) {
      const body = JSON.parse(request.body) as {
        base_info?: { channel_version?: string; bot_agent?: string };
      };
      expect(body.base_info).toEqual({
        channel_version: DEFAULT_CHANNEL_VERSION,
        bot_agent: DEFAULT_BOT_AGENT,
      });
    }
  });

  it("keeps an explicit connector version consistent across body and header", async () => {
    server = new FakeIlinkServer();
    const baseUrl = await server.start();
    const api = new ApiClient({
      baseUrl,
      channelVersion: " 3.7.9-beta.1 ",
      botAgent: "Example/1.0.0",
    });

    await api.getUpdates("", 2000);

    expect(server.requests[0]?.headers["ilink-app-clientversion"]).toBe("198409");
    expect(JSON.parse(server.requests[0]?.body ?? "{}").base_info).toEqual({
      channel_version: "3.7.9-beta.1",
      bot_agent: "Example/1.0.0",
    });
  });

  it("rejects connector versions that cannot be represented by iLink", () => {
    expect(() => new ApiClient({ channelVersion: "standalone-0.1.0" })).toThrow(
      /expected semantic version/,
    );
    expect(() => new ApiClient({ channelVersion: "256.0.0" })).toThrow(
      /between 0 and 255/,
    );
    expect(() =>
      wechatIlinkConfigSchema.parse({
        store: {},
        channelVersion: "standalone-0.1.0",
      }),
    ).toThrow(/channelVersion must be X.Y.Z/);
  });
});
