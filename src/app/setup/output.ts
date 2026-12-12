export const out = (s = "") => process.stderr.write(s + "\n");
export const ok = (b: boolean) => (b ? "✓" : "·");
