import { join, resolve } from "node:path";
import { type Command, Option } from "commander";
import { readConfigDocument } from "../../core/config.ts";
import type { Manifest } from "../../loops/improve/worlds/store.ts";
import type { Part } from "../../loops/improve/worlds/tables.ts";
import type { CliRuntime } from "./runtime.ts";

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const seconds = (since: number) => `${((performance.now() - since) / 1000).toFixed(1)} 秒`;
const several = (value: string, had: string[] | undefined) => [...(had ?? []), ...value.split(",").map((v) => v.trim()).filter(Boolean)];
const line = (w: Manifest) => `${w.createdAt.slice(0, 16)} ${w.id} ${w.name} · ${w.at.slice(0, 16)} 时的样子 · ${w.spaces.filter((s) => s.why === "asked").map((s) => s.name).join("、")} · 材料 ${w.tables.sources?.rows ?? 0}，页面 ${w.tables.pages?.rows ?? 0}，记忆 ${w.tables.memories?.rows ?? 0}`;

/** Nothing here opens this device's library: a source is read as it is, and a world is assembled in a process of its own. */
export function worldCommands(evals: Command, { home }: CliRuntime) {
  const group = evals.command("world").description("冻结库：把几个空间当时的整份知识存下来，随时重建成一个独立的数据目录（docs/v2/loops/worlds.md）");
  const at = (name: string, what: string) => group.command(name).description(what).option("--evals <目录>", "冻结库放在哪（默认是数据目录下的 evals）");
  const dir = (o: { evals?: string }) => {
    if ((readConfigDocument(home()).modules as { disabled?: string[] } | undefined)?.disabled?.includes("improve")) throw new Error("模块 improve 已关闭");
    return o.evals ? resolve(o.evals) : join(home(), "evals");
  };
  at("freeze", "冻结：目标空间加它的相关空间，只读来源")
    .requiredOption("--space <id>", "要冻结的空间，可以写多个", several)
    .option("--from <数据目录>", "从哪个数据目录或备份冻结（默认是这台的数据目录）")
    .option("--name <名字>", "叫什么（默认用空间的 id）")
    .option("--user <id>", "按谁能看到的来（默认是来源里的本人）")
    .option("--node <token>", "只要知识库的这个目录和它下面的，可以写多个", several)
    .option("--chat <id>", "只要这个群，可以写多个", several)
    .option("--source <id>", "只要这份材料，可以写多个", several)
    .action(async (o) => {
      const [{ defaultUser, freezeWorld }, { worldSize }] = await Promise.all([import("../../loops/improve/worlds/freeze.ts"), import("../../loops/improve/worlds/store.ts")]);
      const start = performance.now(), from = { home: o.from ? resolve(o.from) : home() };
      const w = await freezeWorld(from, dir(o), { name: o.name ?? o.space.join("、"), spaces: o.space, user: o.user ?? await defaultUser(from.home), nodes: o.node, chats: o.chat, sources: o.source });
      const size = worldSize(dir(o), w.id);
      console.log(`已冻结，用时 ${seconds(start)}\n${line(w)}\n  压缩后 ${mb(size.rows + size.texts)}（正文 ${mb(size.texts)}，和别的冻结库共用的也算在内）${w.absent.length ? `\n  来源的库里没有这些表：${w.absent.join("、")}` : ""}`);
    });
  at("list", "已有的冻结库").action(async (o) => {
    const worlds = (await import("../../loops/improve/worlds/store.ts")).listWorlds(dir(o));
    console.log(worlds.length ? worlds.map(line).join("\n") : "还没有冻结库");
  });
  at("show", "一份冻结库的范围、各表行数和设置").argument("<id>").option("--json", "输出 JSON").action(async (id, o) => {
    const { readManifest, worldSize } = await import("../../loops/improve/worlds/store.ts");
    const w = readManifest(dir(o), id);
    if (o.json) return void console.log(JSON.stringify(w, null, 1));
    const size = worldSize(dir(o), id), why = { asked: "目标", related: "相关", cited: "只有被引到的材料和随角色带上的经验" };
    console.log(`${line(w)}\n按 ${w.user} 能看到的 · 来源的库 ${w.schema} · omem ${w.omem}${w.commit ? `（${w.commit.slice(0, 9)}）` : ""} · 压缩后 ${mb(size.rows + size.texts)}`);
    for (const s of w.spaces) console.log(`  ${s.id} ${s.name}（${why[s.why]}）`);
    for (const [name, t] of Object.entries(w.tables)) if (t.rows) console.log(`  ${name}：${t.rows} 行，${t.chars} 字`);
    console.log(`  知识库目录：${w.library.files} 个文件，${w.library.chars} 字${w.library.skipped ? `，${w.library.skipped} 个太大的没带` : ""}${w.absent.length ? `\n  来源的库里没有：${w.absent.join("、")}` : ""}`);
  });
  at("restore", "重建成一个新的数据目录：渠道、定时和重排都关着，向量按需").argument("<id>").argument("<目录>", "还不存在或空着的目录")
    .addOption(new Option("--without <部分...>", "不带哪些：pages 页面、栏目、提名、未决问题、指正；conversations 对话记录和工作文件；memories 记忆").choices(["pages", "conversations", "memories"]))
    .option("--vectors <模型>", "把向量也算上，用这台机器上的哪个模型，比如 Xenova/bge-small-zh-v1.5；算一次就存着")
    .action(async (id, into, o) => {
      const start = performance.now();
      await (await import("../../loops/improve/worlds/restore.ts")).restoreWorld(dir(o), id, resolve(into), { without: o.without as Part[] | undefined, vectors: o.vectors });
      console.log(`已重建到 ${resolve(into)}，用时 ${seconds(start)}`);
    });
  at("rm", "删掉一份冻结库，和只有它在用的正文").argument("<id>").action(async (id, o) => {
    const r = (await import("../../loops/improve/worlds/store.ts")).dropWorld(dir(o), id);
    console.log(`已删除 ${id}，清掉 ${r.texts} 份正文（${mb(r.bytes)}）`);
  });
}
