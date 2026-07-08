import { describe, expect, it } from "vitest";
import { deterministicMessageKey, MessageItemType } from "../src/index.js";
import type { WeixinMessage } from "../src/index.js";

describe("deterministicMessageKey", () => {
  it("prefers seq, scoped by sender", () => {
    const msg: WeixinMessage = { from_user_id: "alice", seq: 7, message_id: 9 };
    expect(deterministicMessageKey(msg)).toMatch(
      /^ilink:alice:s:7:0:[0-9a-f]{40}$/,
    );
  });

  it("can additionally scope by credential/session", () => {
    const msg: WeixinMessage = { from_user_id: "alice", seq: 7 };
    expect(deterministicMessageKey(msg, "scanner-a")).toMatch(
      /^ilink:c2Nhbm5lci1h:alice:s:7:0:[0-9a-f]{40}$/,
    );
  });

  it("falls back through message_id then client_id", () => {
    expect(deterministicMessageKey({ from_user_id: "a", message_id: 9 })).toBe(
      "ilink:a:m:9",
    );
    expect(deterministicMessageKey({ from_user_id: "a", client_id: "c9" })).toBe(
      "ilink:a:c:c9",
    );
  });

  it("scopes by sender so the same counter never collides across users", () => {
    const a = deterministicMessageKey({ from_user_id: "alice", message_id: 1 });
    const b = deterministicMessageKey({ from_user_id: "bob", message_id: 1 });
    expect(a).not.toBe(b);
  });

  it("is deterministic in the content-fallback tier (no random component)", () => {
    const msg: WeixinMessage = {
      from_user_id: "a",
      create_time_ms: 123,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: "hi" } }],
    };
    expect(deterministicMessageKey(msg)).toBe(deterministicMessageKey({ ...msg }));
    expect(deterministicMessageKey(msg)).toMatch(/^ilink:a:f:123:[0-9a-f]{40}$/);
  });

  it("differs when content differs in the fallback tier", () => {
    const base = { from_user_id: "a", create_time_ms: 1 } as const;
    const one = deterministicMessageKey({
      ...base,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: "one" } }],
    });
    const two = deterministicMessageKey({
      ...base,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: "two" } }],
    });
    expect(one).not.toBe(two);
  });

  it("does not collide when iLink restarts sequence numbers after relink", () => {
    const firstSession: WeixinMessage = {
      from_user_id: "scanner-a",
      seq: 1,
      create_time_ms: 1_783_150_000_000,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: "hello" } }],
    };
    const redelivery = { ...firstSession };
    const relinkedSession: WeixinMessage = {
      ...firstSession,
      create_time_ms: 1_783_160_000_000,
      item_list: [
        { type: MessageItemType.TEXT, text_item: { text: "hello again" } },
      ],
    };

    expect(deterministicMessageKey(firstSession, "scanner-a")).toBe(
      deterministicMessageKey(redelivery, "scanner-a"),
    );
    expect(deterministicMessageKey(firstSession, "scanner-a")).not.toBe(
      deterministicMessageKey(relinkedSession, "scanner-a"),
    );
  });
});
