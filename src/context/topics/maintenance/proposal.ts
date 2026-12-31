import { dbTurn, run } from "../../../core/db.ts";
import { HttpError, newId, now, stableJson } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { readProposal } from "../../../kernel/proposals/repository.ts";
import { listVisibleProposals, readProposalDetail, submitProposal } from "../../../kernel/proposals/service.ts";
import type { Level, Proposal, ProposalKind } from "../../../kernel/proposals/types.ts";
import { signedIn, type View } from "../access.ts";
import { digest } from "../schema.ts";
import { verify, watchOf, watchSigned, type Signed } from "./policy.ts";

const kind = "topic-watch";
const inputOf = (p: Proposal) => watchSigned.parse(p.change);
const refFor = (user: string, input: Signed) => ({ kind, id: "tw" + digest([user, input]).slice(0, 28) });
function by(p: Proposal) {
  const user = p.origin.userId, input = inputOf(p);
  if (!user || p.from.level !== "personal" || p.from.userId !== user || p.to?.level !== "personal" ||
    p.to.userId !== user || p.from.spaceId !== input.space || p.to.spaceId !== input.space)
    throw new HttpError(403, "只能由本人决定自己的订阅");
  return user;
}
export function offerWatch(ctx: View, raw: Signed, runId: string | null) {
  return dbTurn(async () => {
    const input = watchSigned.parse(raw);
    if (ctx.space !== input.space) throw new HttpError(403, "专题空间不符");
    await watchOf(ctx, input.topic);
    const prior = await readProposal(ctx.app.db, refFor(ctx.viewer, input));
    if (prior && by(prior) === ctx.viewer) return { ...prior.ref, state: prior.state, version: prior.version };
    await verify(ctx, input);
    const p = await submitProposal(ctx.app, { userId: ctx.viewer, runId }, { kind, input });
    return { ...p.ref, state: p.state, version: p.version };
  });
}

export const watchProposal: ProposalKind = {
  id: kind, label: "个人专题维护", schema: watchSigned, store: "proposals", quiet: true,
  async create(app, raw, caller) {
    const input = watchSigned.parse(raw), ctx = signedIn(app, input.space, caller.userId);
    const { name } = await verify(ctx, input);
    const level: Level = { level: "personal", spaceId: input.space, userId: caller.userId };
    const ref = refFor(caller.userId, input);
    if (await readProposal(app.db, ref)) throw new HttpError(409, "这项变更已提出，请查看原提议");
    return { ref, from: level, to: level, title: (input.settings ? "订阅变化 · " : "停止订阅 · ") + name,
      change: input, origin: { type: caller.runId ? "agent" : "human", ...caller }, evidence: { refs: [] },
      state: "pending", nativeState: "pending", version: "", decision: null, decided: null, createdAt: now(),
      resultRefs: [], expiresAt: null, undoUntil: null };
  },
  list: (app, q, caller) => listVisibleProposals(app, caller, { ...q, kind }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind, id }),
  visibleTo: (_app, _viewer, entries) => entries.map(() => false),
  decision: (_app, p) => ({ action: "resource.decide", ownerId: by(p) }),
  async validate(app, p, caller) {
    if (by(p) !== caller.userId) throw new HttpError(403, "只能确认自己的订阅");
    const input = inputOf(p);
    await verify(signedIn(app, input.space, caller.userId), input);
  },
  async preview(app, p) {
    const input = inputOf(p);
    try {
      const preview = await verify(signedIn(app, input.space, by(p)), input);
      const { settings } = input, due = settings?.review;
      return [
        { label: "本人在这台设备上的订阅", before: null, after: preview.note },
        ...(settings ? [
          { label: "复核范围", before: null, after: (settings.refs ? "仅指定记录" : "本专题现有和新增的可读记录") + "，现有 " + preview.count + " 条" },
          { label: "变化字段", before: null, after: preview.fields.join("、") },
          { label: "到期复查", before: null, after: due ? `${preview.dueLabel}${due.days ? "提前 " + due.days + " 天" : "当天"}${due.onlyOpenItem ? "，只核对仍在进行的事项" : ""}` : "不设到期复查" },
        ] : []),
      ];
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return [{ label: "订阅", before: null, after: "以专题页上当前生效的设置为准。待决定的提议如已过时，请重新预览。" }];
    }
  },
  async commit(app, p, caller, action) {
    if (action !== "adopt" && action !== "undo") return;
    const input = inputOf(p), user = by(p);
    if (user !== caller.userId) throw new HttpError(403, "不能代订阅");
    const ctx = signedIn(app, input.space, user);
    const { watch } = await watchOf(ctx, input.topic);
    const at = now(), version = newId("wv"), stop = action === "undo" || !input.settings;
    if (action === "undo") {
      if (!watch?.enabled || watch.proposal_id !== p.ref.id) throw new HttpError(409, "订阅已经改变");
    } else await verify(ctx, input);
    const id = watch?.id ?? newId("wa");
    if (!watch) {
      await run(app.db, `insert into topic_watches
        (id,topic_id,user_id,topic_revision,version,settings,enabled,started_at,updated_at,next_scan,proposal_id)
        values(?,?,?,?,?,?,1,?,?,?,?)`, id, input.topic, user, input.revision, version, stableJson(input.settings), at, at, at, p.ref.id);
    } else {
      const result = await run(app.db, `update topic_watches set topic_revision=?,version=?,settings=?,enabled=?,started_at=?,updated_at=?,
        scanned_at=null,cursor_ref=null,next_scan=?,issue=null,proposal_id=? where id=? and version=?`,
        input.revision, version, stop ? watch.settings : stableJson(input.settings), stop ? 0 : 1, stop ? watch.started_at : at, at,
        stop ? null : at, p.ref.id, id, watch.version);
      if (!result.changes) throw new HttpError(409, "订阅已有新版本，请重新查看");
      await run(app.db, "delete from topic_checks where watch_id=?", id);
    }
    await audit(app, user, stop ? "topic.watch.stop" : "topic.watch.start", id, { proposal: p.ref.id, version, topic: input.topic });
    return { resultRefs: stop ? [] : ["topic:" + input.topic], undoUntil: stop ? null : new Date(Date.now() + 7 * 86400_000).toISOString() };
  },
  summary: p => ({ text: "仅本人在本机查看，不改原记录，不发消息。", link: "#/topics/" + inputOf(p).topic }),
};
