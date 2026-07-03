#!/usr/bin/env npx tsx
/**
 * Smoke-test Bot — exercises every outbound feature the provider supports.
 *
 * On ANY inbound message, it sends the user one of each content type in turn
 * (text, markdown, rich link, image, video, file, voice), catches per-feature
 * failures, and finishes with a summary of what succeeded. Useful for a live
 * end-to-end check of a freshly logged-in bot against a real account.
 *
 * The bot never reacts to its own messages — the provider filters non-user
 * (bot) messages — so there is no send loop.
 *
 * Usage:
 *   pnpm tsx examples/smoke-bot.ts           # first run shows a QR code
 *   pnpm tsx examples/smoke-bot.ts --fresh   # force a new QR login
 */
import os from "node:os";
import path from "node:path";
import {
  Spectrum,
  attachment,
  markdown,
  richlink,
  text,
  voice,
} from "@spectrum-ts/core";
import type { ContentInput } from "@spectrum-ts/core";
import { runQRLogin, wechatIlink } from "../src/index.js";
import { FileStore } from "./file-store.js";
import { messageText } from "./message-text.js";
import { renderQR } from "./render-qr.js";

const STATE_DIR = path.join(os.homedir(), ".wechat-ilink-smoke-bot");

// --- Tiny synthetic media (enough bytes to drive each upload/send path) ---
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const TXT = Buffer.from("Hello from the WeChat iLink smoke-test bot!\n", "utf8");
// A minimal ftyp/mdat MP4 skeleton — enough bytes to exercise the video path.
const MP4 = Buffer.from(
  "AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAAhtZGF0",
  "base64",
);
const VOICE = Buffer.from("#!AMR\n\x00\x00\x00\x00\x00\x00\x00\x00", "binary");

interface Feature {
  name: string;
  build: () => ContentInput;
}

const features: Feature[] = [
  { name: "text", build: () => text("1/7 text — a plain message ✅") },
  {
    name: "markdown",
    build: () => markdown("2/7 **markdown** — _emphasis_, `code`, and a list:\n- one\n- two"),
  },
  { name: "richlink", build: () => richlink("https://www.anthropic.com") },
  {
    name: "image",
    build: () => attachment(PNG_1X1, { name: "smoke.png", mimeType: "image/png" }),
  },
  {
    name: "video",
    build: () => attachment(MP4, { name: "smoke.mp4", mimeType: "video/mp4" }),
  },
  {
    name: "file",
    build: () => attachment(TXT, { name: "smoke.txt", mimeType: "text/plain" }),
  },
  {
    name: "voice",
    build: () => voice(VOICE, { name: "smoke.amr", mimeType: "audio/amr" }),
  },
];

async function runBattery(
  send: (content: ContentInput) => Promise<unknown>,
): Promise<string[]> {
  const results: string[] = [];
  for (const feature of features) {
    try {
      await send(feature.build());
      results.push(`✅ ${feature.name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push(`❌ ${feature.name}: ${msg}`);
      console.error(`  ${feature.name} failed:`, msg);
    }
  }
  return results;
}

async function main(): Promise<void> {
  const fresh = process.argv.includes("--fresh");
  const store = new FileStore(STATE_DIR);

  if (fresh || !(await store.getCredentials())) {
    console.log("Logging in to WeChat iLink…");
    await runQRLogin(store, { onQRCode: renderQR });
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

  console.log(
    "Smoke bot running. Message it and it will send you one of every content type. Ctrl+C to stop.\n",
  );

  for await (const [space, message] of app.messages) {
    console.log(`← ${space.id}: ${messageText(message.content) || "(non-text)"}`);
    console.log(`  running feature battery for ${space.id}…`);

    const results = await runBattery((content) => space.send(content));
    await space
      .send(text(`Smoke test complete:\n${results.join("\n")}`))
      .catch(() => {});

    console.log(`  results: ${results.join(", ")}`);
    await wechatIlink(app).ackDispatched(message.id);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
