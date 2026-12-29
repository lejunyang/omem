import { readFileSync } from "node:fs";
import { produce, type Contents } from "./produce.ts";

// The parent sends the key over a private pipe, never in the command line, environment or files.
// Give the read-only transaction its own process, separate from the service's database turns.
const [home, file, id] = process.argv.slice(2);
const input = readFileSync(0);
try {
  const contents: Contents = JSON.parse(input.subarray(32).toString("utf8"));
  await produce(home, file, id, input.subarray(0, 32), contents);
} catch (e) {
  const reason = (e as NodeJS.ErrnoException).code;
  process.stderr.write(reason === "ENOSPC" ? "生成加密快照的磁盘空间不足" : "无法导出数据或文件");
  process.exitCode = 1;
} finally { input.fill(0); }
