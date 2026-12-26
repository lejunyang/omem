import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { gitAsync, isGitRepoAsync } from "../../core/git.ts";
import { listSpaces } from "../../core/spaces.ts";
import { sha256 } from "../../core/util.ts";
import { appendToSource } from "./store.ts";

/**
 * Code activity: what changed in each repository space since the last look —
 * new commits (with their size) and the shape of uncommitted work. One
 * activity source per repository and day, so the brief, the dreamer and the
 * assistant can tell what the owner has been working on.
 */
async function kv(app: App, key: string, value?: string) {
  if (value === undefined) return (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value;
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, value);
  return value;
}

export async function recordCodeActivity(app: App) {
  const touched: { spaceId: string; sourceId: string; lines: number }[] = [];
  for (const space of await listSpaces(app)) {
    if (!space.rootPath || !await isGitRepoAsync(space.rootPath)) continue;
    const root = space.rootPath;
    const lines: string[] = [];
    const head = (await gitAsync(root, ["rev-parse", "HEAD"])).stdout.trim();
    const branch = (await gitAsync(root, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    const lastHead = await kv(app, `activity:${space.id}:head`);
    if (head && head !== lastHead) {
      const range = lastHead && (await gitAsync(root, ["cat-file", "-e", lastHead])).ok ? [`${lastHead}..${head}`] : ["--since=24.hours", head];
      const log = (await gitAsync(root, ["log", ...range, "--no-merges", "--date=format:%m-%d %H:%M", "--pretty=format:%x1e%h%x1f%an%x1f%ad%x1f%s", "--shortstat"])).stdout;
      for (const entry of log.split("\x1e").filter((e) => e.trim())) {
        const [header, ...rest] = entry.split("\n");
        const [hash, author, date, subject] = header.split("\x1f");
        const stat = rest.join(" ").trim().replace(/\s+/g, " ");
        lines.push(`[${date}] 提交 ${hash}（${author}，${branch}）：${subject}${stat ? `｜${stat}` : ""}`);
      }
      await kv(app, `activity:${space.id}:head`, head);
    }
    // Uncommitted work: record it when its shape changes.
    // Porcelain lines start with a two-letter status and may begin with a space: only trim the end.
    const status = (await gitAsync(root, ["status", "--porcelain"])).stdout.trimEnd();
    const shortstat = (await gitAsync(root, ["diff", "--shortstat"])).stdout;
    const sig = sha256(status + shortstat);
    if (status && sig !== await kv(app, `activity:${space.id}:dirty`)) {
      const files = status.split("\n").filter(Boolean).map((l) => l.slice(3).trim());
      const stat = shortstat.trim();
      const at = new Date().toTimeString().slice(0, 5);
      lines.push(`[${at}] 未提交改动 ${files.length} 个文件${stat ? `（${stat}）` : ""}：${files.slice(0, 12).join(", ")}${files.length > 12 ? " …" : ""}`);
    }
    await kv(app, `activity:${space.id}:dirty`, status ? sig : "");
    if (!lines.length) continue;
    const day = new Date().toISOString().slice(0, 10);
    const r = await appendToSource(app, { spaceId: space.id, kind: "activity", uri: `activity:git:${day}`, title: `代码活动 ${day}（${space.name}）`, lines, meta: { repo: root, day } });
    touched.push({ spaceId: space.id, sourceId: r.id, lines: lines.length });
  }
  return touched;
}
