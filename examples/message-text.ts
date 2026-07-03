import type { Content } from "@spectrum-ts/core";

/** Extract a plain-text view of an inbound message's content. */
export function messageText(content: Content): string {
  if (content.type === "text") return content.text;
  if (content.type === "markdown") return content.markdown;
  return "";
}
