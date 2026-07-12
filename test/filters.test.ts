import { describe, expect, it } from "vitest";
import {
  classifyInboundProvenance,
  filterInbound,
  hasBotRecipientDirectionHint,
  MessageItemType,
  MessageState,
  MessageType,
} from "../src/index.js";
import type { WeixinMessage } from "../src/index.js";

const textItem = [{ type: MessageItemType.TEXT, text_item: { text: "hi" } }];

function msg(overrides: Partial<WeixinMessage>): WeixinMessage {
  return {
    from_user_id: "u1",
    to_user_id: "bot@im.bot",
    message_type: MessageType.USER,
    message_state: MessageState.FINISH,
    item_list: textItem,
    ...overrides,
  };
}

describe("filterInbound", () => {
  it("accepts a finished user text message", () => {
    expect(filterInbound(msg({}))).toEqual({
      accept: true,
      provenance: "user",
    });
  });

  it("accepts the production scanner shape without treating identity as bot provenance", () => {
    const scannerMessage = msg({
      from_user_id: "scanner-a",
      to_user_id: "bot@im.bot",
      client_id: "mmassistant_bypmsg_inbox_123",
    });
    expect(classifyInboundProvenance(scannerMessage)).toBe("user");
    expect(hasBotRecipientDirectionHint(scannerMessage, "scanner-a")).toBe(
      false,
    );
    expect(filterInbound(scannerMessage)).toEqual({
      accept: true,
      provenance: "user",
    });
  });

  it("drops non-user (bot echo) messages", () => {
    expect(filterInbound(msg({ message_type: MessageType.BOT }))).toEqual({
      accept: false,
      reason: "self_or_bot",
      provenance: "bot",
    });
  });

  it("gives an exact outbound receipt precedence over a USER-shaped payload", () => {
    expect(filterInbound(msg({}), { exactOutboundReceipt: true })).toEqual({
      accept: false,
      reason: "outbound_echo_exact",
      provenance: "bot",
    });
  });

  it("uses exact receipts with missing type and never guesses from a rewritten id", () => {
    expect(
      filterInbound(msg({ message_type: undefined }), {
        exactOutboundReceipt: true,
      }),
    ).toEqual({
      accept: false,
      reason: "outbound_echo_exact",
      provenance: "bot",
    });
    expect(
      filterInbound(
        msg({ client_id: "provider-rewritten", message_type: MessageType.USER }),
      ),
    ).toEqual({ accept: true, provenance: "user" });
    expect(filterInbound(msg({ message_type: undefined }))).toEqual({
      accept: false,
      reason: "unclassified_direction",
      provenance: "unknown",
    });
  });

  it("quarantines unknown direction instead of guessing from sender identity", () => {
    const inverseDirection = msg({
      from_user_id: "",
      to_user_id: "scanner-a",
    });
    expect(hasBotRecipientDirectionHint(inverseDirection, "scanner-a")).toBe(
      true,
    );
    expect(classifyInboundProvenance(inverseDirection)).toBe("unknown");
    expect(filterInbound(inverseDirection)).toEqual({
      accept: false,
      reason: "unclassified_direction",
      provenance: "unknown",
    });
  });

  it("drops streaming partials so the final is not eaten by dedupe", () => {
    expect(
      filterInbound(msg({ message_state: MessageState.GENERATING })),
    ).toEqual({ accept: false, reason: "partial", provenance: "user" });
  });

  it("drops group messages (no mention metadata exists)", () => {
    expect(filterInbound(msg({ group_id: "g@chatroom" }))).toEqual({
      accept: false,
      reason: "group_unsupported",
      provenance: "user",
    });
  });

  it("drops recalls", () => {
    expect(filterInbound(msg({ delete_time_ms: 123 }))).toEqual({
      accept: false,
      reason: "recall",
      provenance: "user",
    });
  });

  it("drops empty and unrenderable messages", () => {
    expect(filterInbound(msg({ item_list: [] }))).toEqual({
      accept: false,
      reason: "empty",
      provenance: "user",
    });
    expect(filterInbound(msg({ item_list: [{ type: 999 }] }))).toEqual({
      accept: false,
      reason: "unsupported_type",
      provenance: "user",
    });
  });
});
