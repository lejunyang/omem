import { seqFind } from "../../../core/seq.ts";
import YAML from "yaml";
import type { App } from "../../../core/app.ts";
import { gitAsync } from "../../../core/git.ts";
import { HttpError } from "../../../core/util.ts";
import { commitNow } from "../../../kernel/peers/library-history.ts";
import { flowExists, flowVisibleIn, hasRunner, listFlows, parseFlowForSave, readFlow, runnerApproved, saveFlow } from "../definitions.ts";
import { proposeFlow } from "../engine/advance.ts";
import { requireFlowEdit } from "./access.ts";

/** 存一份流程。带插件执行动作的先发卡给实例主人，批准了才存。 */
export async function submitFlow(app: App, id: string, raw: string, userId: string) {
  const f = await parseFlowForSave(app, raw, userId);
  if (f.id !== id) throw new HttpError(400, "路径 id 必须与流程定义 id 相同");
  await requireFlowEdit(app, userId, id, f);
  if (hasRunner(f) && !await runnerApproved(app, f)) return { askId: (await proposeFlow(app, raw, { actor: "owner", userId })).id };
  return saveFlow(app, raw, userId);
}

const visible = (app: App, id: string, spaces: ReadonlySet<string> | null) => seqFind(listFlows(app), async (f) => f.id === id && await flowVisibleIn(app, f.definition, spaces));

/** 从通用流程复制一份归某个空间，记下来源和知识库现在的提交；之后两份各改各的。 */
export async function copyFlow(app: App, from: string, to: { space: string; id: string; name: string }, userId: string, spaces: ReadonlySet<string> | null) {
  const source = await visible(app, from, spaces);
  if (!source?.definition) throw new HttpError(404, `没有流程 ${from}`);
  if (source.definition.space) throw new HttpError(400, "只能从通用流程复制");
  if (flowExists(app, to.id)) throw new HttpError(409, `编号 ${to.id} 已经有一份流程在用，换一个`);
  const head = await gitAsync(app.libraryDir, ["rev-parse", "HEAD"]);
  const doc = YAML.parseDocument(source.raw), map = doc.contents as YAML.YAMLMap;
  doc.set("id", to.id);
  doc.set("name", to.name);
  // 模板写的适用空间对这一份没有意义。
  if (source.definition.for?.spaces) doc.deleteIn(["for", "spaces"]);
  if (source.definition.for && !source.definition.for.kinds) doc.delete("for");
  const at = map.items.findIndex((p) => String((p.key as YAML.Scalar).value) === "name") + 1;
  map.items.splice(at, 0, doc.createPair("space", to.space), doc.createPair("from", { flow: from, ...(head.ok ? { version: head.stdout.trim() } : {}) }));
  return submitFlow(app, to.id, doc.toString(), userId);
}

/** 复制来的流程，模板后来改了什么：复制时的原文和现在的原文。 */
export async function flowSource(app: App, id: string, spaces: ReadonlySet<string> | null) {
  const { from } = await readFlow(app, id, spaces);
  if (!from) return null;
  const then = from.version ? await gitAsync(app.libraryDir, ["show", `${commitNow(app.libraryDir, from.version)}:_flows/${from.flow}.yaml`]) : null;
  const now = await visible(app, from.flow, spaces);
  const before = then?.ok ? then.stdout : null, after = now?.raw ?? null;
  return { flow: from.flow, name: now?.definition?.name ?? from.flow, before, after, changed: before !== null && after !== null && before !== after };
}
