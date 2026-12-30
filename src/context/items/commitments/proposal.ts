import { HttpError, localStamp, now, sha256 } from "../../../core/util.ts";
import { listVisibleProposals, readProposalDetail } from "../../../kernel/proposals/service.ts";
import { readProposal } from "../../../kernel/proposals/repository.ts";
import type { Level, Proposal, ProposalKind } from "../../../kernel/proposals/types.ts";
import { basis, ownItem } from "./answers.ts";
import { adopt, commitmentInput, confirmable, excerpt, planFor, withdraw, type Plan } from "./store.ts";

const KIND = "item-commitment";
const planOf = (p: Proposal) => p.change as Plan;
const responsible = (p: Proposal) => {
  if (p.from.level !== "personal" || p.origin.userId !== p.from.userId) throw new HttpError(403, "只有事项本人能核实答复");
  return p.from.userId;
};

/** Only a pointer and character offsets go into the personal proposal. No copy of a member's answer. */
export const commitmentKind: ProposalKind = {
  id: KIND, label: "进展中的承诺", store: "proposals", schema: commitmentInput, quiet: true,
  async create(app, raw, caller) {
    const input = commitmentInput.parse(raw);
    const plan = await planFor(app, input, caller.userId);
    const item = await ownItem(app, plan.itemId, caller.userId);
    const level: Level = { level: "personal", spaceId: item.spaceId, userId: caller.userId };
    const ref = { kind: KIND, id: "pc" + sha256(JSON.stringify(plan)).slice(0, 24) };
    if (await readProposal(app.db, ref)) throw new HttpError(409, "这份提议已经记录，请查看原提议或核对新的进展");
    return { ref, from: level, to: level, change: plan, title: "核对成员承诺的时间与复查安排",
      origin: { type: caller.runId ? "agent" : "human", ...caller }, evidence: { refs: [] },
      state: "pending", nativeState: "pending", version: "", decision: null, decided: null,
      expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now() };
  },
  list: (app, q, caller) => listVisibleProposals(app, caller, { ...q, kind: KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: KIND, id }),
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  decision: (_app, p) => ({ action: "resource.decide", ownerId: responsible(p) }),
  async validate(app, p, caller) {
    if (responsible(p) !== caller.userId) throw new HttpError(403, "请由事项本人确认");
    await confirmable(app, planOf(p), caller.userId);
  },
  async preview(app, p) {
    const plan = planOf(p);
    try {
      const item = await ownItem(app, plan.itemId, responsible(p));
      const a = await basis(app, item, plan.change);
      if (a.revision !== plan.source) throw new HttpError(409, "答复已变化");
      const stamp = (t: string) => t.length === 10 ? t : localStamp(t, app.config.timezone) + " " + app.config.timezone;
      return [
        { label: "事项", before: null, after: item.title + (plan.stage ? " · " + plan.stage.name : "") },
        { label: "成员原话", before: null, after: a.name + " · " + excerpt(plan, a) },
        { label: "原话时间与收到时间", before: null, after: stamp(a.saidAt) + " / " + stamp(a.receivedAt) },
        { label: "承诺时间", before: null, after: stamp(plan.promised) },
        { label: "本地复查", before: null, after: plan.checkAt ? stamp(plan.checkAt) : "不安排定时复查" },
        { label: "正式截止保持不变", before: null, after: item.dueAt ? stamp(item.dueAt) : "未设置" },
      ];
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return [{ label: "依据", before: null, after: "事项或原答复当前无法核实" }];
    }
  },
  async commit(app, p, caller, action) {
    if (action !== "adopt" && action !== "undo") return;
    if (responsible(p) !== caller.userId) throw new HttpError(403, "请由事项本人确认");
    const plan = planOf(p);
    if (action === "undo") {
      await withdraw(app, plan, caller.userId, p.ref.id);
      return { resultRefs: [], undoUntil: null };
    }
    await adopt(app, plan, caller.userId, p.ref.id);
    return { resultRefs: ["item:" + plan.itemId],
      undoUntil: new Date(Math.max(Date.now() + 7 * 86400_000, Date.parse(plan.checkAt ?? plan.promised))).toISOString() };
  },
  summary(p) {
    return { text: "核对进展原话后记录承诺。复查只核对现有进展，不改截止、不发消息。", link: "#/items/" + encodeURIComponent(planOf(p).itemId) };
  },
};
