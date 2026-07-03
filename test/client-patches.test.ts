import { afterEach, describe, expect, it } from "vitest";
import { ApiClient } from "../src/index.js";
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
});
