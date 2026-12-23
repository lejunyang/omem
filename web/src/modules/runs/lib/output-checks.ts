/** 运行页的“发出前检查”（GET /api/runs/:id/output-checks）：每一处查过的文字和两版的对照。docs/v2/kernel/output-check.md 第 7 节。 */
import { diffLines } from "../../../lib/diff";
import type { ChangeBlock, ChangeFile } from "../../../ui/diff/ChangeBlocks.vue";
import type { Problem, Verdict } from "../../agent/lib/answer-check";

export type OutputCheck = {
  id: string; at: string; output: string; label: string; target: string; template: string; templateName: string;
  outcome: "passed" | "noted" | "returned" | "revised" | "original" | "dropped" | "held" | "lost"; ms: number; preferred: "original" | "revised" | null;
  text: string; problems: Problem[]; answers: Verdict[]; revised: string | null; revisedProblems: Problem[] | null;
};

const OUTCOME: Record<OutputCheck["outcome"], { text: string; tone: "" | "ok" | "warn" }> = {
  passed: { text: "没问题", tone: "ok" },
  noted: { text: "照常写出去了", tone: "warn" },
  returned: { text: "退回了，还没写成", tone: "warn" },
  revised: { text: "改了一次", tone: "ok" },
  original: { text: "用了原来的", tone: "warn" },
  dropped: { text: "没有再写", tone: "" },
  held: { text: "等人批准", tone: "" },
  lost: { text: "没写出去", tone: "warn" },
};
/** 最后怎样；改过一次还有没过的，说出还剩几条。 */
export function outcomeOf({ outcome, revisedProblems }: Pick<OutputCheck, "outcome" | "revisedProblems">) {
  const left = outcome === "revised" ? revisedProblems?.length ?? 0 : 0;
  return left ? { text: `改了一次，还有 ${left} 条没过`, tone: "warn" as const } : OUTCOME[outcome];
}

/** 写到哪里，看得懂的才给：群、消息和事项的只是内部编号，回答的是 `/pair 改稿` 的记号。 */
export const placeOf = ({ output, target }: Pick<OutputCheck, "output" | "target">) => (["answer", "lark-message", "notify"].includes(output) ? "" : target);

/** 一段一段分开：空行隔开的，和没有缩进的每一行；代码块和表格不拆。 */
function parts(text: string): string[] {
  const out: string[] = [];
  let fence = false, joined = false;
  for (const line of text.trim().split(/\r?\n/)) {
    const mark = /^\s*(```|~~~)/.test(line), table = /^\s*\|/.test(line);
    if (!line.trim() && !fence) { joined = false; continue; }
    if (joined && (fence || /^\s/.test(line) || table && /^\s*\|/.test(out[out.length - 1].split("\n").at(-1)!))) out[out.length - 1] += `\n${line}`;
    else out.push(line);
    if (mark) fence = !fence;
    joined = true;
  }
  return out;
}
/** 比较时一段算一行，段里的换行先用它顶着。 */
const BREAK = String.fromCharCode(0x2028);
/** 两版对照：连着的一串改动里，第几段旧的对第几段新的。 */
export function versions(before: string, after: string): ChangeFile {
  const flat = (text: string) => parts(text).map((p) => p.split("\n").join(BREAK)).join("\n");
  const blocks: ChangeBlock[] = [], gone: string[] = [], come: string[] = [];
  const settle = () => {
    for (let i = 0; i < Math.max(gone.length, come.length); i++) {
      const rewrite = i < gone.length && i < come.length;
      if (i < gone.length) blocks.push({ kind: "del", text: gone[i], rewrite });
      if (i < come.length) blocks.push({ kind: "add", text: come[i], rewrite });
    }
    gone.length = come.length = 0;
  };
  for (const { op, text } of diffLines(flat(before), flat(after))) {
    const block = text.split(BREAK).join("\n");
    if (op === "=") (settle(), blocks.push({ kind: "same", text: block }));
    else (op === "-" ? gone : come).push(block);
  }
  settle();
  const count = (kind: ChangeBlock["kind"], rewrite: boolean) => blocks.filter((b) => b.kind === kind && !!b.rewrite === rewrite).length;
  return { path: "", name: "两版对照", status: "changed", format: "md", counts: { removed: count("del", false), added: count("add", false), rewrite: count("add", true) }, blocks };
}
