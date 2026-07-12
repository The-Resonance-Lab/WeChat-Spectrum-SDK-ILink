/**
 * Inbound filter chain.
 *
 * The iLink long-poll delivers every message unfiltered: bot echoes, streaming
 * partials, group messages, recalls, and rich types the protocol can't
 * represent. Processing the wrong ones causes duplicate turns, dropped finals,
 * or empty turns, so we filter before claiming — recording each drop's reason
 * for observability.
 */
import { MessageType, MessageState, MessageItemType } from "./ilink/index.js";
import type { WeixinMessage } from "./ilink/index.js";

export type FilterVerdict =
  | { accept: true; provenance: "user" }
  | { accept: false; reason: string; provenance: InboundProvenance };

export type InboundProvenance = "user" | "bot" | "unknown";

export interface InboundGateContext {
  /** Exact, credential-scoped match against a durable pre-send receipt. */
  exactOutboundReceipt?: boolean;
}

const SUPPORTED_ITEM_TYPES = new Set<number>([
  MessageItemType.TEXT,
  MessageItemType.IMAGE,
  MessageItemType.VOICE,
  MessageItemType.FILE,
  MessageItemType.VIDEO,
]);

/**
 * Classify transport provenance without using scanner identity. In iLink, the
 * QR scanner is the real user, so `from_user_id === credentialKey` is normal
 * user traffic and is deliberately not part of this decision.
 */
export function classifyInboundProvenance(
  msg: WeixinMessage,
  exactOutboundReceipt = false,
): InboundProvenance {
  if (exactOutboundReceipt) return "bot";
  if (msg.message_type === MessageType.BOT) return "bot";
  if (
    msg.message_type === MessageType.USER &&
    msg.to_user_id?.endsWith("@im.bot")
  ) {
    return "user";
  }
  return "unknown";
}

/**
 * Shadow-only signal for the inverse request direction used by SDK sends.
 * It is intentionally not part of the hard verdict until a real provider echo
 * proves that iLink preserves these fields on return.
 */
export function hasBotRecipientDirectionHint(
  msg: WeixinMessage,
  credentialKey: string,
): boolean {
  return Boolean(
    msg.to_user_id === credentialKey &&
      (!msg.from_user_id || msg.from_user_id.endsWith("@im.bot")),
  );
}

/**
 * Decide whether an inbound message should reach the agent. Provenance is
 * evaluated before content filters so an exact outbound receipt always wins,
 * even if the provider labels the echo as USER.
 */
export function filterInbound(
  msg: WeixinMessage,
  context: InboundGateContext = {},
): FilterVerdict {
  const provenance = classifyInboundProvenance(
    msg,
    context.exactOutboundReceipt === true,
  );

  if (context.exactOutboundReceipt) {
    return { accept: false, reason: "outbound_echo_exact", provenance };
  }
  if (provenance === "bot") {
    return { accept: false, reason: "self_or_bot", provenance };
  }
  if (provenance === "unknown") {
    return { accept: false, reason: "unclassified_direction", provenance };
  }

  // Drop streaming partials: a later FINISH with the same id would be eaten
  //    by the DB dedupe if we processed the partial first.
  if (msg.message_state === MessageState.GENERATING) {
    return { accept: false, reason: "partial", provenance };
  }

  // 3. Groups are unsupported (no mention metadata exists in the protocol, so
  //    a mentions-only policy is impossible).
  if (msg.group_id) {
    return { accept: false, reason: "group_unsupported", provenance };
  }

  // 4. Recalls.
  if (msg.delete_time_ms) {
    return { accept: false, reason: "recall", provenance };
  }

  // 5. Nothing renderable: empty item list, or every item is a type we can't
  //    map (location/card/sticker/system/...). These would surface as empty
  //    turns.
  const items = msg.item_list ?? [];
  if (items.length === 0) {
    return { accept: false, reason: "empty", provenance };
  }
  const hasRenderable = items.some(
    (it) => it.type != null && SUPPORTED_ITEM_TYPES.has(it.type),
  );
  if (!hasRenderable) {
    return { accept: false, reason: "unsupported_type", provenance };
  }

  return { accept: true, provenance };
}
