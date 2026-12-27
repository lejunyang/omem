import { extname } from "node:path";

/** File selection shared by working-tree and commit imports. */
export const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", "target", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".idea", ".vscode", "coverage", ".cache", ".turbo", ".gradle", "vendor", ".omem"]);
const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg", ".pdf", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".zip", ".gz", ".tgz", ".7z", ".rar", ".jar", ".war", ".class", ".so", ".dll", ".dylib", ".exe", ".bin", ".wasm", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".mov", ".avi", ".webm", ".wav", ".flac", ".db", ".sqlite", ".lock", ".onnx", ".safetensors", ".gguf", ".pt", ".npy", ".parquet",
]);
const LOCKFILES = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum|composer\.lock|Gemfile\.lock|osdk\.lock)$/;
export const MAX_TEXT_BYTES = 1_000_000;

export function looksBinary(buf: Buffer) {
  return buf.subarray(0, 8000).includes(0);
}

export const repoFileKind = (rel: string): "doc" | "code" => /\.(md|markdown|mdx|txt|rst|adoc)$/i.test(rel) ? "doc" : "code";

export function repoFile(rel: string, readBinary?: (file: string) => boolean) {
  if (rel.split("/").some(part => SKIP_DIRS.has(part)) || LOCKFILES.test(rel)) return false;
  if (BINARY_EXT.has(extname(rel).toLowerCase()) && !readBinary?.(rel)) return false;
  return !/\.min\.(js|css)$/.test(rel) && !/\.map$/.test(rel);
}

export function globToRegex(pattern: string) {
  const p = pattern.replace(/^\.\//, "").replace(/\/$/, "/**");
  const re = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp(`^${re}${p.includes("*") ? "" : "(/.*)?"}$`);
}
