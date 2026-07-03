import { describe, expect, it, vi } from "vitest";
import { deliverContent } from "../src/index.js";
import type { ApiClient } from "../src/index.js";
import type { Content } from "@spectrum-ts/core";

function fakeApi() {
  const sendMessage = vi.fn(async (_req: { msg?: unknown }) => ({ ret: 0 }));
  return { api: { sendMessage } as unknown as ApiClient, sendMessage };
}

describe("deliverContent", () => {
  const token = async () => "ctx-1";

  it("sends text via a single sendmessage with the echoed context token", async () => {
    const { api, sendMessage } = fakeApi();
    const id = await deliverContent(
      api,
      "u1",
      { type: "text", text: "hi there" } as Content,
      token,
    );
    expect(typeof id).toBe("string");
    expect(sendMessage).toHaveBeenCalledOnce();
    const req = sendMessage.mock.calls[0]![0] as unknown as {
      msg: { to_user_id: string; context_token: string; item_list: unknown[] };
    };
    expect(req.msg.to_user_id).toBe("u1");
    expect(req.msg.context_token).toBe("ctx-1");
    expect(req.msg.item_list[0]).toMatchObject({ text_item: { text: "hi there" } });
  });

  it("maps markdown and richlink to text sends", async () => {
    const { api, sendMessage } = fakeApi();
    await deliverContent(api, "u", { type: "markdown", markdown: "# H" } as Content, token);
    await deliverContent(
      api,
      "u",
      { type: "richlink", url: "https://x.test" } as Content,
      token,
    );
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it("throws UnsupportedError for reactions before resolving a token", async () => {
    const { api } = fakeApi();
    const tokenSpy = vi.fn(async () => "c");
    await expect(
      deliverContent(api, "u", { type: "reaction" } as unknown as Content, tokenSpy),
    ).rejects.toMatchObject({ name: "UnsupportedError" });
    // Token must NOT be resolved for unsupported content (ordering guarantee).
    expect(tokenSpy).not.toHaveBeenCalled();
  });
});
