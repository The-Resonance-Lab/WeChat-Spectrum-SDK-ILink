import { describe, expect, it } from "vitest";
import {
  filterInbound,
  MessageItemType,
  MessageState,
  MessageType,
} from "../src/index.js";
import type { WeixinMessage } from "../src/index.js";

const textItem = [{ type: MessageItemType.TEXT, text_item: { text: "hi" } }];

function msg(overrides: Partial<WeixinMessage>): WeixinMessage {
  return {
    from_user_id: "u1",
    message_type: MessageType.USER,
    message_state: MessageState.FINISH,
    item_list: textItem,
    ...overrides,
  };
}

describe("filterInbound", () => {
  it("accepts a finished user text message", () => {
    expect(filterInbound(msg({}))).toEqual({ accept: true });
  });

  it("drops non-user (bot echo) messages", () => {
    expect(filterInbound(msg({ message_type: MessageType.BOT }))).toEqual({
      accept: false,
      reason: "self_or_bot",
    });
  });

  it("drops scanner self-echoes even when iLink marks them as user messages", () => {
    expect(filterInbound(msg({ from_user_id: "scanner-a" }), "scanner-a")).toEqual({
      accept: false,
      reason: "self_or_bot",
    });
    expect(filterInbound(msg({ from_user_id: "u1" }), "scanner-a")).toEqual({
      accept: true,
    });
  });

  it("drops streaming partials so the final is not eaten by dedupe", () => {
    expect(
      filterInbound(msg({ message_state: MessageState.GENERATING })),
    ).toEqual({ accept: false, reason: "partial" });
  });

  it("drops group messages (no mention metadata exists)", () => {
    expect(filterInbound(msg({ group_id: "g@chatroom" }))).toEqual({
      accept: false,
      reason: "group_unsupported",
    });
  });

  it("drops recalls", () => {
    expect(filterInbound(msg({ delete_time_ms: 123 }))).toEqual({
      accept: false,
      reason: "recall",
    });
  });

  it("drops empty and unrenderable messages", () => {
    expect(filterInbound(msg({ item_list: [] }))).toEqual({
      accept: false,
      reason: "empty",
    });
    expect(filterInbound(msg({ item_list: [{ type: 999 }] }))).toEqual({
      accept: false,
      reason: "unsupported_type",
    });
  });
});
