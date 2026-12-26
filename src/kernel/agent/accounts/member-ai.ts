import { resolveRunProfile } from "../run/runner.ts";
import { loginPolicyReason, policyScope } from "../prompt/ai-policy.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { allProfiles } from "../../../core/config.ts";
import { findUser, updateUser } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { isAiMember } from "./accounts.ts";
import { backendAvailable } from "../backends/availability.ts";
import { getThread, updateThread, type Thread } from "../session/threads.ts";

export type MemberAiPick = { profile?: string; model?: string; effort?: string };
export type MemberAi = MemberAiPick & { guidance?: string };

const field = (max: number) => z.string().trim().max(max).optional();
const settingsSchema = z.object({ profile: field(200), model: field(200), effort: field(80), guidance: field(2000) }).strict();

export async function memberAi(app: App, userId?: string): Promise<MemberAi> {
  return userId && await isAiMember(app, userId) ? (await findUser(app, userId))?.settings.memberAi ?? {} : {};
}

export async function setMemberAi(app: App, userId: string, patch: unknown): Promise<MemberAi> {
  if (!await isAiMember(app, userId)) throw new HttpError(403, "个人 AI 设置仅供成员使用");
  const result = settingsSchema.safeParse(patch);
  if (!result.success) throw new HttpError(400, "AI 设置格式有误，偏好说明最多 2000 字");
  const next = { ...await memberAi(app, userId), ...result.data };
  if (next.profile && result.data.profile !== undefined) {
    const profile = allProfiles(app.config).find(p => p.id === next.profile);
    if (!profile || !await backendAvailable(profile, app.home, app, userId)) throw new HttpError(400, "所选后端不可用：" + next.profile);
  }
  if (next.profile || next.model || next.effort) {
    const effective = await resolveRunProfile(app, { userId, actor: { role: "assistant" }, profileId: next.profile, model: next.model, effort: next.effort });
    const conflict = await loginPolicyReason(app, userId, policyScope(app, "ask"), effective);
    if (conflict) throw new HttpError(400, conflict);
  }
  const saved = { profile: next.profile || undefined, model: next.model || undefined, effort: next.effort || undefined, guidance: next.guidance || undefined };
  await updateUser(app, userId, { settings: { memberAi: saved } });
  return saved;
}

export async function memberThreadAi(app: App, thread: Thread, userId: string): Promise<MemberAiPick> {
  const local = thread.settings.memberAi?.[userId];
  const personal = await memberAi(app, userId);
  const usePersonalModel = !local?.profile || local.profile === personal.profile;
  return {
    profile: local?.profile ?? personal.profile,
    model: local?.model ?? (usePersonalModel ? personal.model : undefined),
    effort: local?.effort ?? (usePersonalModel && !local?.model ? personal.effort : undefined),
  };
}

export async function setMemberThreadAi(app: App, threadId: string, userId: string, patch: MemberAiPick) {
  const all = (await getThread(app, threadId)).settings.memberAi ?? {};
  const next = { ...all, [userId]: { ...all[userId], ...patch } };
  if (!Object.values(next[userId]).some(Boolean)) delete next[userId];
  await updateThread(app, threadId, { settings: { memberAi: next } });
}
