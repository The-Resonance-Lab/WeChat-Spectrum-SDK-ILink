import { describe, expect, it } from "vitest";
import { messageToContent, MessageItemType } from "../src/index.js";
import type { WeixinMessage } from "../src/index.js";

const opts = {
  cdnBaseUrl: "http://127.0.0.1:1/cdn",
  mediaTimeoutMs: 500,
  maxMediaBytes: 1024,
};

function withItems(items: WeixinMessage["item_list"]): WeixinMessage {
  return { from_user_id: "u", create_time_ms: 1, item_list: items };
}

describe("messageToContent", () => {
  it("maps text", () => {
    const c = messageToContent(
      withItems([{ type: MessageItemType.TEXT, text_item: { text: "hello" } }]),
      opts,
    );
    expect(c).toMatchObject({ type: "text", text: "hello" });
  });

  it("keeps voice audio alongside the speech-to-text transcript", () => {
    const c = messageToContent(
      withItems([
        {
          type: MessageItemType.VOICE,
          voice_item: {
            text: "spoken words",
            encode_type: 4,
            sample_rate: 16_000,
            media: { encrypt_query_param: "q", aes_key: "k" },
          },
        },
      ]),
      opts,
    );
    expect(c).toMatchObject({
      type: "voice",
      transcript: "spoken words",
      name: "voice.silk",
      mimeType: "audio/silk",
      sampleRate: 16_000,
    });
    expect(c).toEqual(expect.objectContaining({
      read: expect.any(Function),
      stream: expect.any(Function),
    }));
  });

  it("maps an image to a lazy attachment", () => {
    const c = messageToContent(
      withItems([
        {
          type: MessageItemType.IMAGE,
          image_item: {
            media: { encrypt_query_param: "q", aes_key: "k" },
            mid_size: 200,
          },
        },
      ]),
      opts,
    );
    expect(c).toMatchObject({ type: "attachment", mimeType: "image/jpeg" });
  });

  it("read() rejects media whose declared size exceeds the cap (no download)", async () => {
    const c = messageToContent(
      withItems([
        {
          type: MessageItemType.FILE,
          file_item: {
            media: { encrypt_query_param: "q", aes_key: "k" },
            file_name: "big.bin",
            len: "999999",
          },
        },
      ]),
      opts,
    );
    expect(c).toMatchObject({ type: "attachment", name: "big.bin" });
    await expect(
      (c as { read: () => Promise<Buffer> }).read(),
    ).rejects.toThrow(/exceeds cap/);
  });

  it("returns null when nothing is renderable", () => {
    expect(messageToContent(withItems([{ type: 999 }]), opts)).toBeNull();
    expect(
      messageToContent(
        withItems([{ type: MessageItemType.TEXT, text_item: { text: "   " } }]),
        opts,
      ),
    ).toBeNull();
  });
});
