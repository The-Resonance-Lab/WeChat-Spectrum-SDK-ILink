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
  | { accept: true }
  | { accept: false; reason: string };

const SUPPORTED_ITEM_TYPES = new Set<number>([
  MessageItemType.TEXT,
  MessageItemType.IMAGE,
  MessageItemType.VOICE,
  MessageItemType.FILE,
  MessageItemType.VIDEO,
]);

/**
 * Decide whether an inbound message should reach the agent. Ordered so the
 * cheapest, most decisive checks run first.
 */
export function filterInbound(msg: WeixinMessage, credentialKey?: string): FilterVerdict {
  // 1. iLink can mark scanner-originated echoes as USER; the session credential
  //    is the reliable discriminator for those rows.
  if (isCredentialSelfEcho(msg, credentialKey)) {
    return { accept: false, reason: "self_or_bot" };
  }

  // 2. Only real user messages — never our own bot echoes.
  if (msg.message_type !== MessageType.USER) {
    return { accept: false, reason: "self_or_bot" };
  }

  // 3. Drop streaming partials: a later FINISH with the same id would be eaten
  //    by the DB dedupe if we processed the partial first.
  if (msg.message_state === MessageState.GENERATING) {
    return { accept: false, reason: "partial" };
  }

  // 4. Groups are unsupported (no mention metadata exists in the protocol, so
  //    a mentions-only policy is impossible).
  if (msg.group_id) {
    return { accept: false, reason: "group_unsupported" };
  }

  // 5. Recalls.
  if (msg.delete_time_ms) {
    return { accept: false, reason: "recall" };
  }

  // 6. Nothing renderable: empty item list, or every item is a type we can't
  //    map (location/card/sticker/system/...). These would surface as empty
  //    turns.
  const items = msg.item_list ?? [];
  if (items.length === 0) {
    return { accept: false, reason: "empty" };
  }
  const hasRenderable = items.some(
    (it) => it.type != null && SUPPORTED_ITEM_TYPES.has(it.type),
  );
  if (!hasRenderable) {
    return { accept: false, reason: "unsupported_type" };
  }

  return { accept: true };
}

export function isCredentialSelfEcho(msg: WeixinMessage, credentialKey?: string): boolean {
  return Boolean(credentialKey && msg.from_user_id === credentialKey);
}
