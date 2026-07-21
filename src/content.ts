/**
 * Map an inbound WeixinMessage to a Spectrum `Content` value.
 *
 * Media is exposed lazily: `read()` downloads and decrypts on demand, enforcing
 * a timeout and a size cap the underlying client does not. `read()` throws on a
 * violation rather than mapping to null, so the consumer can degrade to
 * text-only dispatch instead of the whole message being silently dropped.
 */
import type { Content } from "@spectrum-ts/core";
import {
  asAttachment,
  asText,
  asVoice,
} from "@spectrum-ts/core/authoring";
import {
  MessageItemType,
  downloadMediaFromItem,
  getMimeFromFilename,
} from "./ilink/index.js";
import type { MessageItem, WeixinMessage } from "./ilink/index.js";

export interface ContentMapOptions {
  cdnBaseUrl: string;
  mediaTimeoutMs: number;
  maxMediaBytes: number;
}

/** Voice `encode_type` -> MIME, including the codec bytes observed from iLink. */
function voiceMime(encodeType: number | undefined): string {
  switch (encodeType) {
    // iLink currently emits raw SILK_V3 bytes for both values in production,
    // including messages whose protocol enum still reports 4 (speex).
    case 4:
    case 6:
      return "audio/silk";
    case 5:
      return "audio/amr";
    case 7:
      return "audio/mpeg";
    case 8:
      return "audio/ogg";
    default:
      return "audio/mp4";
  }
}

function voiceName(mimeType: string): string {
  switch (mimeType) {
    case "audio/silk":
      return "voice.silk";
    case "audio/amr":
      return "voice.amr";
    case "audio/mpeg":
      return "voice.mp3";
    case "audio/ogg":
      return "voice.ogg";
    default:
      return "voice.m4a";
  }
}

function declaredSize(item: MessageItem): number | undefined {
  if (item.image_item?.mid_size) return item.image_item.mid_size;
  if (item.video_item?.video_size) return item.video_item.video_size;
  if (item.file_item?.len) {
    const n = Number(item.file_item.len);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function bufferReaders(read: () => Promise<Buffer>): {
  read: () => Promise<Buffer>;
  stream: () => Promise<ReadableStream>;
} {
  return {
    read,
    stream: async () => {
      const bytes = await read();
      return new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes));
          controller.close();
        },
      });
    },
  };
}

/** Build a lazy, timed, size-capped reader over a media item. */
function makeLazyRead(
  item: MessageItem,
  opts: ContentMapOptions,
): () => Promise<Buffer> {
  return async () => {
    // Cheap conservative pre-check. declaredSize is the ciphertext-padded size
    // for image/video (≤16 bytes over plaintext) — a safe upper bound against
    // the cap — and plaintext for files; it is absent for voice and for media
    // that omit their size, which the streaming ceiling below covers.
    const declared = declaredSize(item);
    if (declared != null && declared > opts.maxMediaBytes) {
      throw new Error(
        `media exceeds cap (declared ${declared} > ${opts.maxMediaBytes} bytes)`,
      );
    }
    // A single controller both bounds the download time and, on timeout,
    // actually aborts the in-flight fetch (rather than leaving it running).
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.mediaTimeoutMs);
    let downloaded;
    try {
      downloaded = await downloadMediaFromItem(item, opts.cdnBaseUrl, {
        signal: controller.signal,
        maxBytes: opts.maxMediaBytes,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!downloaded) throw new Error("media has no downloadable content");
    // Post-decrypt ceiling (the streaming cap bounds ciphertext; plaintext can
    // differ by the AES padding but never exceeds the cap meaningfully).
    if (downloaded.data.length > opts.maxMediaBytes) {
      throw new Error(
        `media exceeds cap (${downloaded.data.length} > ${opts.maxMediaBytes} bytes)`,
      );
    }
    return downloaded.data;
  };
}

/** Map a single renderable item to Content, or null if not renderable. */
function itemToContent(
  item: MessageItem,
  opts: ContentMapOptions,
): Content | null {
  switch (item.type) {
    case MessageItemType.TEXT: {
      const text = item.text_item?.text?.trim();
      return text ? asText(text) : null;
    }

    case MessageItemType.VOICE: {
      // Keep the provider transcript as metadata on the voice content. Returning
      // text here used to discard the only lazy handle to the original audio.
      const stt = item.voice_item?.text?.trim();
      const { read, stream } = bufferReaders(makeLazyRead(item, opts));
      const mimeType = voiceMime(item.voice_item?.encode_type);
      const voice = asVoice({
        name: voiceName(mimeType),
        mimeType,
        size: declaredSize(item),
        read,
        stream,
      });
      const sampleRate = item.voice_item?.sample_rate;
      return Object.assign(voice, {
        ...(stt ? { transcript: stt } : {}),
        ...(typeof sampleRate === "number" && Number.isFinite(sampleRate)
          ? { sampleRate }
          : {}),
      });
    }

    case MessageItemType.IMAGE: {
      const { read, stream } = bufferReaders(makeLazyRead(item, opts));
      return asAttachment({
        name: "image.jpg",
        mimeType: "image/jpeg",
        size: declaredSize(item),
        read,
        stream,
      });
    }

    case MessageItemType.VIDEO: {
      const { read, stream } = bufferReaders(makeLazyRead(item, opts));
      return asAttachment({
        name: "video.mp4",
        mimeType: "video/mp4",
        size: declaredSize(item),
        read,
        stream,
      });
    }

    case MessageItemType.FILE: {
      const name = item.file_item?.file_name ?? "file";
      const { read, stream } = bufferReaders(makeLazyRead(item, opts));
      return asAttachment({
        name,
        mimeType: getMimeFromFilename(name),
        size: declaredSize(item),
        read,
        stream,
      });
    }

    default:
      return null;
  }
}

/**
 * Convert an inbound message to Content. Returns the first renderable item's
 * content (iLink messages are effectively single-item), or null if nothing
 * maps — callers should have filtered such messages already.
 */
export function messageToContent(
  msg: WeixinMessage,
  opts: ContentMapOptions,
): Content | null {
  for (const item of msg.item_list ?? []) {
    const content = itemToContent(item, opts);
    if (content) return content;
  }
  return null;
}
