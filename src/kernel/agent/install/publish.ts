import { lstatSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CodingToolInstaller } from "../../../../packages/plugin-sdk/credential.ts";
import { moduleDirectory } from "./locations.ts";
import { executable } from "./storage.ts";

/** Only a trusted provider chooses the download. Publish atomically after checking the entire tree. */
export async function publishTool(destination: string, provider: CodingToolInstaller, version: string, lifetime: AbortSignal, format: "binary" | "node" = "binary") {
  lifetime.throwIfAborted();
  const directory = mkdtempSync(join(dirname(destination), ".new-"));
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(10 * 60_000)]);
  try {
    await provider.install({ directory, version, signal });
    signal.throwIfAborted();
    if (format === "node") moduleDirectory(directory, { ...provider, version });
    else {
      const bin = join(directory, "bin");
      if (realpathSync(bin) !== bin || readdirSync(bin).some(file => file !== provider.name) || !executable(join(bin, provider.name), directory))
        throw new Error("安装器没有提供约定的命令");
    }
    for (const name of readdirSync(directory, { recursive: true, encoding: "utf8" })) {
      const f = lstatSync(join(directory, name));
      if (!f.isDirectory() && (!f.isFile() || f.nlink !== 1)) throw new Error("工具目录中只允许独立的文件和目录");
    }
    renameSync(directory, destination);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
