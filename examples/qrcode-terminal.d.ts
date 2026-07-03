// Ambient declaration for the optional `qrcode-terminal` dependency, which
// ships no types.
declare module "qrcode-terminal" {
  export function generate(text: string, options?: { small?: boolean }): void;
  const _default: { generate: typeof generate };
  export default _default;
}
