/**
 * QR-code login helper.
 *
 * Drives the QR login flow directly against the low-level ApiClient so it can
 * be resilient to a flaky network: a transient error while polling status is
 * treated as "keep waiting on the SAME QR" rather than abandoning it and
 * minting a new one (which would strand a scan the user already made). Only a
 * genuine server-reported "expired" rotates the QR. On success the resulting
 * credentials are persisted via the caller's state store.
 */
import { ApiClient } from "./ilink/index.js";
import type { QRLoginOptions } from "./ilink/index.js";
import type { IlinkCredentials, IlinkStateStore } from "./types.js";
import { normalizeAccountId } from "./ilink/index.js";

export interface RunQRLoginOptions extends QRLoginOptions {
  /** Base URL to begin login against (defaults to the iLink production host). */
  baseUrl?: string;
  /** Tencent connector compatibility version advertised during login. */
  channelVersion?: string;
  /** Upstream app identity for Tencent-side observability. */
  botAgent?: string;
  /** Overall deadline for the whole flow, in ms (default 30 min). */
  timeoutMs?: number;
  /** Max genuine QR expiries to ride out before giving up (default 60). */
  maxRefreshes?: number;
  /** bot_type (default "3"). */
  botType?: string;
}

function log(msg: string): void {
  console.error(`[wechat-ilink] ${msg}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run `fn` with a hard timeout, so a black-holed request cannot hang forever. */
async function withTimeout<T>(fn: () => Promise<T>, ms: number): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) =>
        ctrl.signal.addEventListener("abort", () =>
          reject(new Error("timed out")),
        ),
      ),
    ]);
  } finally {
    clearTimeout(t);
  }
}

/** Fetch a QR code, retrying through transient network failures. */
async function fetchQRCode(
  api: ApiClient,
  botType: string | undefined,
  deadline: number,
): Promise<{ qrcode: string; imgContent: string }> {
  let attempt = 0;
  for (;;) {
    if (Date.now() > deadline) throw new Error("login timed out fetching a QR code");
    try {
      const resp = await withTimeout(() => api.getQRCode(botType), 20_000);
      return { qrcode: resp.qrcode, imgContent: resp.qrcode_img_content };
    } catch (err) {
      attempt++;
      const m = err instanceof Error ? err.message : String(err);
      log(`QR fetch failed (attempt ${attempt}, retrying): ${m}`);
      await sleep(1_000);
    }
  }
}

/**
 * Drive QR login to completion and persist the credentials. Returns the saved
 * credentials. Throws only on the overall timeout or too many genuine expiries.
 */
export async function runQRLogin(
  store: IlinkStateStore,
  opts: RunQRLoginOptions = {},
): Promise<IlinkCredentials> {
  const api = new ApiClient({
    baseUrl: opts.baseUrl,
    channelVersion: opts.channelVersion,
    botAgent: opts.botAgent,
  });
  const deadline = Date.now() + (opts.timeoutMs ?? 30 * 60_000);
  const maxRefreshes = opts.maxRefreshes ?? 60;

  let current = await fetchQRCode(api, opts.botType, deadline);
  await opts.onQRCode?.(current.imgContent);
  let refreshes = 0;
  let announcedScan = false;

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) throw new Error("login cancelled");

    let status;
    try {
      // pollQRCodeStatus long-polls (~35s) and self-resolves to "wait" on its
      // own client abort; wrap it so a network error is ALSO just "keep
      // waiting on the same QR" instead of aborting the whole flow.
      status = await withTimeout(() => api.pollQRCodeStatus(current.qrcode), 45_000);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      log(`status poll failed (transient, still waiting on the same QR): ${m}`);
      await sleep(1_000);
      continue;
    }
    opts.onStatus?.(status.status);

    switch (status.status) {
      case "wait":
        break;

      case "scaned":
        if (!announcedScan) {
          announcedScan = true;
          log("QR scanned — waiting for you to confirm on your phone…");
        }
        break;

      case "expired": {
        refreshes++;
        announcedScan = false;
        if (refreshes > maxRefreshes) {
          throw new Error(
            `QR code expired ${maxRefreshes} times without a confirmed scan.`,
          );
        }
        log(`QR expired; showing a fresh one (#${refreshes + 1}).`);
        current = await fetchQRCode(api, opts.botType, deadline);
        await opts.onQRCode?.(current.imgContent);
        break;
      }

      case "confirmed": {
        if (!status.bot_token || !status.ilink_bot_id) {
          throw new Error("login confirmed but server returned no bot token/id");
        }
        const creds: IlinkCredentials = {
          botToken: status.bot_token,
          accountId: normalizeAccountId(status.ilink_bot_id),
          baseUrl: status.baseurl,
          userId: status.ilink_user_id,
        };
        await store.saveCredentials(creds);
        return creds;
      }
    }
  }

  throw new Error("login timed out");
}
