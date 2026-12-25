import type { z } from "zod";
import type { App } from "../../../core/app.ts";
import { getUser, updateUser } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import type { selfThresholdSchema } from "../../config/setting-levels.ts";
import { audit, isOwner } from "../../identity/permissions.ts";
import { extensions } from "../../modules/extension-points.ts";
import { ownSuggestion, sceneThreshold } from "../decision-log.ts";
import { DECISION_SCENES, PERSONAL_SCENES, type MyThreshold, type PersonalScene } from "../decision-scenes.ts";
import { planEditor } from "./manage.ts";

/**
 * 成员自己的判断门槛（docs/v2/kernel/ai-models.md）：哪些场景能按人写在 decision-scenes.ts 的 `personal`，取值在 `sceneThreshold`。
 * 这里只管看和改：列出现在真的在替他判的那几个，关掉的、收回的不列也不收新的值。
 */
declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 按人的场景里，现在会替这个成员判的。每个模块答自己的，关着的模块不问。 */
    judgedFor(app: App, userId: string): PersonalScene[];
  }
}

const judgedFor = (app: App, userId: string) => new Set(extensions("judgedFor").flatMap((scenes) => scenes(app, userId)));

function requireMember(app: App, userId: string) {
  if (isOwner(app, userId)) throw new HttpError(400, "本人的在 设置 → 后端与模型 → 决策 里改");
  if (!planEditor(app, userId)) throw new HttpError(403, "只有成员可以看和改自己的判断门槛");
}

export function myThresholds(app: App, userId: string): MyThreshold[] {
  requireMember(app, userId);
  const own = getUser(app, userId).settings.thresholds ?? {}, judged = judgedFor(app, userId);
  return PERSONAL_SCENES.filter((scene) => judged.has(scene)).map((scene) => ({
    scene, value: sceneThreshold(app, scene, userId), default: sceneThreshold(app, scene, null), own: own[scene] !== undefined,
    ...ownSuggestion(app, scene, userId),
  }));
}

/** null 改回默认，以后跟着全局的走。 */
export function setMyThresholds(app: App, userId: string, set: z.infer<typeof selfThresholdSchema>) {
  requireMember(app, userId);
  const judged = judgedFor(app, userId), next = { ...getUser(app, userId).settings.thresholds };
  for (const [scene, value] of Object.entries(set) as [PersonalScene, number | null][]) {
    if (value === null) delete next[scene];
    else if (judged.has(scene)) next[scene] = value;
    else throw new HttpError(409, `现在没有在替你判「${DECISION_SCENES[scene].label}」，不能设`);
  }
  updateUser(app, userId, { settings: { thresholds: Object.keys(next).length ? next : undefined } });
  audit(app, userId, "decision-thresholds.self", userId, set);
}
