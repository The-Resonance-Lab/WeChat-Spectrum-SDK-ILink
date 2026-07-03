/**
 * QR-code login helper.
 *
 * Runs the full iLink QR login flow and persists the resulting credentials via
 * the caller's state store, so the running provider can pick them up (a
 * database-backed store lets a login heal a degraded bridge without a redeploy).
 */
import { ApiClient, loginWithQRCode, normalizeAccountId } from "./ilink/index.js";
import type { QRLoginOptions } from "./ilink/index.js";
import type { IlinkCredentials, IlinkStateStore } from "./types.js";

export interface RunQRLoginOptions extends QRLoginOptions {
  /** Base URL to begin login against (defaults to the iLink production host). */
  baseUrl?: string;
  /**
   * Whole-flow retries. A single transient network error during status polling
   * rejects the entire `loginWithQRCode` call, so retrying the whole flow is
   * the only robust recovery.
   */
  retries?: number;
}

/**
 * Drive QR login to completion and persist credentials. Returns the saved
 * credentials. Throws if login fails after all retries.
 */
export async function runQRLogin(
  store: IlinkStateStore,
  opts: RunQRLoginOptions = {},
): Promise<IlinkCredentials> {
  const retries = opts.retries ?? 2;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const api = new ApiClient({ baseUrl: opts.baseUrl });
    try {
      const result = await loginWithQRCode(api, opts);
      if (!result.connected || !result.botToken || !result.accountId) {
        throw new Error(result.message || "login did not complete");
      }
      const creds: IlinkCredentials = {
        botToken: result.botToken,
        accountId: normalizeAccountId(result.accountId),
        baseUrl: result.baseUrl,
        userId: result.userId,
      };
      await store.saveCredentials(creds);
      return creds;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[wechat-ilink] login attempt ${attempt + 1} failed (${msg}); retrying…`,
        );
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`login failed: ${String(lastError)}`);
}
