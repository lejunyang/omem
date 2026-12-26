import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { findPeer } from "../../kernel/peers/peers.ts";
import type { FlowStage } from "../flows/definitions.ts";
import { studyScope } from "./scope.ts";

export type StudyEnv = { id: string; name: string; note: string; thirdParty: boolean; ai?: FlowStage["ai"]; peer?: string };
export async function studyEnvs(app: App, item: string): Promise<StudyEnv[]> {
  return [{ id: "local", name: "本机", note: "在本机的研究工作区里执行。", thirdParty: (await studyScope(app, item)).thirdParty }, ...app.config.studies.envs];
}
export async function resolveEnv(app: App, item: string, value: string) {
  const key = value.trim().toLowerCase() || "local", envs = await studyEnvs(app, item);
  const found = envs.find((e) => e.id.toLowerCase() === key || e.name.trim().toLowerCase() === key);
  if (!found) throw new HttpError(400, `不认识执行环境「${value}」。可以用的执行环境：\n${envs.map((e) => `${e.id} / ${e.name}：${e.note.split(/\r?\n/)[0]}`).join("\n")}`);
  return found;
}
export async function envMaterials(app: App, item: string) {
  return `## 可以用的执行环境\n${(await studyEnvs(app, item)).map((e) => `- ${e.id} / ${e.name}\n${e.note}${e.peer ? `\n试验派给本人的另一台设备 ${e.peer}，由它用自己的模型、在它自己的工作区里跑；那台要有同一个仓库（按远端地址认）` : ""}\n${e.thirdParty ? "可以" : "不可以"}执行第三方样本的代码`).join("\n\n")}`;
}
/**
 * Settings → 流程: an environment that hands its trials to another device names one paired here, and
 * not a server known to be someone else's. Only the entries whose device is new or changed are
 * checked, so unpairing a device later does not lock the rest of the settings (its trials are then
 * recorded as unable to run, with why).
 */
export async function checkEnvPeers(app: App, next: StudyEnv[], before: StudyEnv[] = app.config.studies.envs) {
  const { knownCards } = await import("../../kernel/peers/mesh.ts");
  for (const e of next) {
    if (!e.peer || before.some((b) => b.id === e.id && b.peer === e.peer)) continue;
    if (!findPeer(app, e.peer)) throw new HttpError(400, `执行环境「${e.name}」的设备 ${e.peer} 没有配对：先在 设置 → 设备 里添加它`);
    if ((await knownCards(app)).find((c) => c.peer === e.peer)?.card?.as === "service") throw new HttpError(400, `执行环境「${e.name}」：${e.peer} 是别人的服务，试验只派给你自己的设备`);
  }
}
export const thirdPartyReason = "这个方向要执行第三方样本的代码：在研究的范围里打开本机执行，或让它换一个允许的环境";
export async function checkDirectionChoice(app: App, item: string, d: { env: string; third_party: number }, allowCode?: boolean) {
  if (d.third_party && !(await resolveEnv(app, item, d.env)).thirdParty) throw new HttpError(409, thirdPartyReason);
  const scope = await studyScope(app, item);
  if (allowCode && !scope.allowCode) throw new HttpError(409, "先在研究范围里打开可以改代码");
  return allowCode ?? scope.allowCode;
}
export async function trialStage(app: App, item: string, env: string, d: FlowStage): Promise<FlowStage> {
  return { ...d, ai: (await resolveEnv(app, item, env)).ai ?? d.ai };
}
