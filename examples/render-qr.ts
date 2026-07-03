/**
 * QR rendering for the examples. Uses `qrcode-terminal` when installed
 * (`pnpm add qrcode-terminal`); otherwise prints the URL to scan.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export async function renderQR(url: string): Promise<void> {
  try {
    // Load as CJS: qrcode-terminal is a CommonJS module and a dynamic ESM
    // import of it can fail to expose `generate` under tsx.
    const qrcode = require("qrcode-terminal") as {
      generate: (text: string, opts: { small?: boolean }) => void;
    };
    console.log("\nScan this QR code with WeChat (Discover → Scan):\n");
    qrcode.generate(url, { small: true });
    console.log(`\n(or open the URL: ${url})\n`);
    return;
  } catch {
    /* fall through to URL */
  }
  console.log("\nScan this QR code URL with WeChat:\n", url, "\n");
}
