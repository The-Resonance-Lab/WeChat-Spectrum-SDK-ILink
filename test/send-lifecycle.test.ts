import { describe, expect, it, vi } from "vitest";
import { IlinkApiError } from "../src/index.js";
import type { ApiClient } from "../src/index.js";
import {
  sendImage,
  sendText,
  type SendMessageLifecycle,
} from "../src/ilink/index.js";

function apiWith(
  send: (req: unknown) => Promise<unknown> = async () => ({ ret: 0 }),
) {
  const sendMessage = vi.fn(send);
  return {
    api: { sendMessage } as unknown as ApiClient,
    sendMessage,
  };
}

describe("outbound receipt lifecycle", () => {
  it("prepares before provider I/O and settles after success", async () => {
    const order: string[] = [];
    const { api } = apiWith(async () => {
      order.push("provider");
      return { ret: 0 };
    });
    const lifecycle: SendMessageLifecycle = {
      prepared: async ({ partIndex }) => {
        order.push(`prepared:${partIndex}`);
      },
      settled: async ({ partIndex, outcome }) => {
        order.push(`settled:${partIndex}:${outcome}`);
      },
    };

    await sendText(api, "scanner-a", "hello", "ctx", lifecycle);
    expect(order).toEqual(["prepared:0", "provider", "settled:0:sent"]);
  });

  it("does not call the provider when durable preparation fails", async () => {
    const { api, sendMessage } = apiWith();
    await expect(
      sendText(api, "scanner-a", "hello", "ctx", {
        prepared: async () => {
          throw new Error("receipt store unavailable");
        },
      }),
    ).rejects.toThrow("receipt store unavailable");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("settles definite provider rejection as failed and transport ambiguity as unknown", async () => {
    for (const [error, expected] of [
      [new IlinkApiError("sendmessage", -5, "rejected"), "failed"],
      [new Error("socket reset"), "unknown"],
    ] as const) {
      const { api } = apiWith(async () => {
        throw error;
      });
      const outcomes: string[] = [];
      await expect(
        sendText(api, "scanner-a", "hello", "ctx", {
          settled: async ({ outcome }) => {
            outcomes.push(outcome);
          },
        }),
      ).rejects.toBe(error);
      expect(outcomes).toEqual([expected]);
    }
  });

  it("registers every multipart request with a stable part index", async () => {
    const { api, sendMessage } = apiWith();
    const prepared: Array<{ clientId: string; partIndex: number }> = [];
    await sendImage(
      api,
      "scanner-a",
      {
        filekey: "file",
        downloadEncryptedQueryParam: "download",
        aeskey: "00112233445566778899aabbccddeeff",
        fileSize: 5,
        fileSizeCiphertext: 16,
      },
      "ctx",
      "caption",
      {
        prepared: async ({ clientId, partIndex }) => {
          prepared.push({ clientId, partIndex });
        },
      },
    );

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(prepared.map((item) => item.partIndex)).toEqual([0, 1]);
    expect(new Set(prepared.map((item) => item.clientId)).size).toBe(2);
  });

  it("keeps both multipart receipts when the second provider request fails", async () => {
    let calls = 0;
    const { api } = apiWith(async () => {
      calls += 1;
      if (calls === 2) throw new IlinkApiError("sendmessage", -5, "rejected");
      return { ret: 0 };
    });
    const prepared: string[] = [];
    const settled: string[] = [];
    const lifecycle: SendMessageLifecycle = {
      prepared: async ({ clientId, partIndex }) => {
        prepared.push(`${partIndex}:${clientId}`);
      },
      settled: async ({ clientId, partIndex, outcome }) => {
        settled.push(`${partIndex}:${outcome}:${clientId}`);
      },
    };

    await expect(
      sendImage(
        api,
        "scanner-a",
        {
          filekey: "file",
          downloadEncryptedQueryParam: "download",
          aeskey: "00112233445566778899aabbccddeeff",
          fileSize: 5,
          fileSizeCiphertext: 16,
        },
        "ctx",
        "caption",
        lifecycle,
      ),
    ).rejects.toMatchObject({ name: "IlinkApiError" });

    expect(prepared).toHaveLength(2);
    expect(settled.map((item) => item.split(":").slice(0, 2).join(":"))).toEqual([
      "0:sent",
      "1:failed",
    ]);
    expect(prepared[0]!.split(":").slice(1).join(":"))
      .toBe(settled[0]!.split(":").slice(2).join(":"));
    expect(prepared[1]!.split(":").slice(1).join(":"))
      .toBe(settled[1]!.split(":").slice(2).join(":"));
  });
});
