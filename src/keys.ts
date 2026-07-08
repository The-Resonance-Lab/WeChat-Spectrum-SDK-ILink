/**
 * Deterministic, sender-scoped dedupe keys for inbound messages.
 *
 * The old SDK's in-process dedupe layer is gone; the host's DB claim (keyed on
 * this id) is the only dedupe. Every id field on a WeixinMessage is optional,
 * so we derive a tiered key and NEVER fall back to a random id — a random id
 * would double-process a redelivered message.
 *
 * Every tier is scoped by `from_user_id`: a bare `message_id` is plausibly a
 * per-conversation counter, so an unscoped key could collide across users and
 * silently drop a message in the now-sole dedupe layer.
 */
import crypto from "node:crypto";
import type { WeixinMessage } from "./ilink/index.js";

function sha1(input: string): string {
  return crypto.createHash("sha1").update(input).digest("hex");
}

function encodeAddressPart(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

/** Stable content fingerprint for the fallback tier. */
function contentFingerprint(msg: WeixinMessage): string {
  const parts: string[] = [];
  for (const item of msg.item_list ?? []) {
    if (item.msg_id) parts.push(`id:${item.msg_id}`);
    if (item.text_item?.text) parts.push(`t:${item.text_item.text}`);
    if (item.voice_item?.text) parts.push(`v:${item.voice_item.text}`);
    if (item.image_item?.media?.encrypt_query_param)
      parts.push(`img:${item.image_item.media.encrypt_query_param}`);
    if (item.file_item?.file_name) parts.push(`f:${item.file_item.file_name}`);
    parts.push(`ty:${item.type ?? 0}`);
  }
  return sha1(parts.join("|"));
}

/**
 * Derive the deterministic dedupe key. Tiers, in order of preference:
 *   ilink:{user}:s:{seq}:{create_time_ms}:{sha1(content)}
 *   ilink:{user}:m:{message_id}
 *   ilink:{user}:c:{client_id}
 *   ilink:{user}:f:{create_time_ms}:{sha1(content)}
 */
export function deterministicMessageKey(
  msg: WeixinMessage,
  credentialKey?: string,
): string {
  const user = msg.from_user_id ?? "unknown";
  const prefix = credentialKey
    ? `ilink:${encodeAddressPart(credentialKey)}:${user}`
    : `ilink:${user}`;
  if (msg.seq != null) {
    const ts = msg.create_time_ms ?? 0;
    return `${prefix}:s:${msg.seq}:${ts}:${contentFingerprint(msg)}`;
  }
  if (msg.message_id != null) return `${prefix}:m:${msg.message_id}`;
  if (msg.client_id) return `${prefix}:c:${msg.client_id}`;
  const ts = msg.create_time_ms ?? 0;
  return `${prefix}:f:${ts}:${contentFingerprint(msg)}`;
}
