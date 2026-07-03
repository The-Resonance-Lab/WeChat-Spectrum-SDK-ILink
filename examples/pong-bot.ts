#!/usr/bin/env npx tsx
/**
 * Pong Bot — the smallest complete example of the WeChat iLink provider.
 *
 * Replies "pong" to any message containing "ping". Demonstrates the full loop:
 * QR login → durable store → Spectrum provider → per-message ack.
 *
 * Usage:
 *   pnpm tsx examples/pong-bot.ts            # first run shows a QR code
 *   pnpm tsx examples/pong-bot.ts            # later runs resume the session
 *   pnpm tsx examples/pong-bot.ts --fresh    # force a new QR login
 */
import os from "node:os";
import path from "node:path";
import { Spectrum } from "@spectrum-ts/core";
import { runQRLogin, wechatIlink } from "../src/index.js";
import { FileStore } from "./file-store.js";
import { messageText } from "./message-text.js";
import { renderQR } from "./render-qr.js";

const STATE_DIR = path.join(os.homedir(), ".wechat-ilink-pong-bot");

async function main(): Promise<void> {
  const fresh = process.argv.includes("--fresh");
  const store = new FileStore(STATE_DIR);

  if (fresh || !(await store.getCredentials())) {
    console.log("Logging in to WeChat iLink…");
    // Generous window so the QR keeps refreshing while you scan.
    await runQRLogin(store, {
      onQRCode: renderQR,
      maxRefreshes: 60,
      timeoutMs: 30 * 60_000,
    });
    console.log("Login complete.\n");
  }

  const app = await Spectrum({
    providers: [wechatIlink.config({ store, lineRef: "wechat" })],
  });

  const shutdown = () => {
    void app.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  console.log("Pong bot running. Send it a message containing “ping”. Ctrl+C to stop.\n");

  for await (const [space, message] of app.messages) {
    const text = messageText(message.content);
    console.log(`← ${space.id}: ${text}`);
    if (/ping/i.test(text)) {
      await space.send("pong");
      console.log(`→ ${space.id}: pong`);
    }
    // Durably mark handled so it is never re-dispatched after a restart.
    await wechatIlink(app).ackDispatched(message.id);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
