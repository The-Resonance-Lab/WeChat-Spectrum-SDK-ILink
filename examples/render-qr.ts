/**
 * QR rendering for the examples. Uses `qrcode-terminal` when installed
 * (`pnpm add qrcode-terminal`); otherwise prints the URL to scan.
 */
export async function renderQR(url: string): Promise<void> {
  try {
    // Optional dependency — imported dynamically so the SDK has no hard dep.
    const mod = await import("qrcode-terminal");
    const generate = mod.default?.generate ?? mod.generate;
    if (generate) {
      console.log("\nScan this QR code with WeChat:\n");
      generate(url, { small: true });
      return;
    }
  } catch {
    /* fall through to URL */
  }
  console.log("\nScan this QR code URL with WeChat:\n", url, "\n");
}
