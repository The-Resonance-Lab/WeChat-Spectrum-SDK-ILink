/**
 * Download and optionally decrypt media from the WeChat CDN.
 */
import { decryptAesEcb } from "./aes-ecb.js";
import { buildCdnDownloadUrl } from "./cdn-url.js";

/** Options for a CDN download: cancellation and a hard byte ceiling. */
export interface CdnDownloadOptions {
  /** Aborts the in-flight request (e.g. on a download timeout). */
  signal?: AbortSignal;
  /**
   * Maximum bytes to read. Enforced as a streaming ceiling — the download is
   * cancelled the moment the running total exceeds it, so an oversized or
   * size-lying response never fully buffers into memory.
   */
  maxBytes?: number;
}

/**
 * Download raw bytes from the CDN (no decryption). Honors an abort signal and a
 * streaming size cap so a huge/black-holed response cannot OOM the process.
 */
async function fetchCdnBytes(
  url: string,
  opts: CdnDownloadOptions = {},
): Promise<Buffer> {
  const res = await fetch(url, opts.signal ? { signal: opts.signal } : {});
  if (!res.ok) {
    const body = await res.text().catch(() => "(unreadable)");
    throw new Error(`CDN download ${res.status} ${res.statusText}: ${body}`);
  }

  const max = opts.maxBytes;
  if (max != null) {
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > max) {
      throw new Error(`CDN media exceeds cap (declared ${declared} > ${max} bytes)`);
    }
  }

  // No cap or no stream body → fall back to buffering the whole response.
  if (max == null || !res.body) {
    return Buffer.from(await res.arrayBuffer());
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`CDN media exceeds cap (${total} > ${max} bytes)`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

/**
 * Parse CDNMedia.aes_key into a raw 16-byte AES key.
 *
 * Two encodings are observed:
 *   - base64(raw 16 bytes)           -> images (aes_key from media field)
 *   - base64(hex string of 16 bytes) -> file / voice / video
 *
 * In the second case, base64-decoding yields 32 ASCII hex chars which must
 * then be parsed as hex to recover the actual 16-byte key.
 */
export function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) {
    return decoded;
  }
  if (
    decoded.length === 32 &&
    /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))
  ) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  throw new Error(
    `aes_key must decode to 16 raw bytes or 32-char hex string, got ${decoded.length} bytes`,
  );
}

/**
 * Download and AES-128-ECB decrypt a CDN media file. Returns plaintext Buffer.
 */
export async function downloadAndDecrypt(
  encryptedQueryParam: string,
  aesKeyBase64: string,
  cdnBaseUrl: string,
  opts: CdnDownloadOptions = {},
): Promise<Buffer> {
  const key = parseAesKey(aesKeyBase64);
  const url = buildCdnDownloadUrl(encryptedQueryParam, cdnBaseUrl);
  const encrypted = await fetchCdnBytes(url, opts);
  return decryptAesEcb(encrypted, key);
}

/**
 * Download plain (unencrypted) bytes from the CDN.
 */
export async function downloadPlain(
  encryptedQueryParam: string,
  cdnBaseUrl: string,
  opts: CdnDownloadOptions = {},
): Promise<Buffer> {
  const url = buildCdnDownloadUrl(encryptedQueryParam, cdnBaseUrl);
  return fetchCdnBytes(url, opts);
}
