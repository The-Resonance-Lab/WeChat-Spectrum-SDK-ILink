/**
 * Deliver a Spectrum `Content` value to an iLink user.
 *
 * Media v1 uses a temp-file shim: the bridge holds in-memory Buffers, while the
 * iLink upload pipeline takes file paths. We write to a temp file (extension
 * derived from the MIME type so the pipeline routes it correctly) and unlink in
 * `finally`. A Buffer-native path is a documented follow-up.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UnsupportedError, toVCard } from "@spectrum-ts/core";
import type { Content } from "@spectrum-ts/core";
import {
  getExtensionFromMime,
  sendMediaFile,
  sendText,
} from "./ilink/index.js";
import type { ApiClient } from "./ilink/index.js";
import type { SendMessageLifecycle } from "./ilink/index.js";

const PLATFORM = "WeChatIlink";

/** A function that resolves the context token for the target user on demand. */
export type TokenResolver = () => Promise<string>;

/** Strip path separators so a display name is a safe single filename. */
function safeBaseName(name: string): string {
  return path.basename(name).replace(/[\\/:*?"<>|]/g, "_") || "file";
}

/**
 * Write a buffer into a fresh temp directory under its display name, send it,
 * and remove the directory. Using a per-send directory means `sendMediaFile`
 * (which derives the recipient-visible filename from `path.basename`) preserves
 * the real name instead of a random temp basename, with no collisions.
 */
async function sendBuffer(
  api: ApiClient,
  to: string,
  buf: Buffer,
  mimeType: string,
  contextToken: string,
  preferredName?: string,
  lifecycle?: SendMessageLifecycle,
): Promise<string> {
  const ext =
    preferredName && preferredName.includes(".")
      ? preferredName.slice(preferredName.lastIndexOf("."))
      : getExtensionFromMime(mimeType);
  const name = preferredName ? safeBaseName(preferredName) : `media${ext}`;
  const dir = await mkdtemp(path.join(os.tmpdir(), "wechat-ilink-"));
  const filePath = path.join(dir, name);
  try {
    await writeFile(filePath, buf);
    return await sendMediaFile(
      api,
      to,
      filePath,
      contextToken,
      undefined,
      lifecycle,
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Deliver one Content value. Returns the client id of the last request sent.
 *
 * The context token is resolved LAZILY (via `resolveToken`) only for content
 * that actually sends — so unsupported content throws `UnsupportedError`
 * (which Spectrum core warn-swallows) BEFORE a missing token would throw the
 * non-swallowed `ContextTokenMissingError`.
 *
 * Throws:
 *  - `UnsupportedError` for content the channel cannot represent.
 *  - any other error (e.g. a missing token or an API failure) for the caller.
 */
export async function deliverContent(
  api: ApiClient,
  to: string,
  content: Content,
  resolveToken: TokenResolver,
  lifecycle?: SendMessageLifecycle,
): Promise<string> {
  switch (content.type) {
    case "text":
      return sendText(api, to, content.text, await resolveToken(), lifecycle);

    case "markdown":
      return sendText(api, to, content.markdown, await resolveToken(), lifecycle);

    case "richlink":
      return sendText(api, to, content.url, await resolveToken(), lifecycle);

    case "app":
      return sendText(
        api,
        to,
        await content.url(),
        await resolveToken(),
        lifecycle,
      );

    case "attachment": {
      const buf = await content.read();
      return sendBuffer(
        api,
        to,
        buf,
        content.mimeType ?? "application/octet-stream",
        await resolveToken(),
        content.name,
        lifecycle,
      );
    }

    case "voice": {
      // No native voice bubble in v1 — deliver the audio as a file attachment.
      const buf = await content.read();
      return sendBuffer(
        api,
        to,
        buf,
        content.mimeType ?? "audio/mp4",
        await resolveToken(),
        content.name ?? "voice.m4a",
        lifecycle,
      );
    }

    case "contact": {
      const vcard = await toVCard(content);
      const name = content.name?.formatted ?? content.name?.first ?? "contact";
      return sendBuffer(
        api,
        to,
        Buffer.from(vcard, "utf8"),
        "text/vcard",
        await resolveToken(),
        `${name}.vcf`,
        lifecycle,
      );
    }

    case "reply":
      // iLink send cannot quote — deliver the reply body as a plain message.
      return deliverContent(api, to, content.content, resolveToken, lifecycle);

    case "reaction":
      throw UnsupportedError.content("reaction", PLATFORM);

    default:
      throw UnsupportedError.content(
        (content as { type: string }).type,
        PLATFORM,
      );
  }
}
