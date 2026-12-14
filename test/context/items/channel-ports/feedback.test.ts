import { afterEach, expect, it, vi } from "vitest";
import { testApp, testHome } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import * as points from "../../../../src/kernel/channels/points.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { feedbackStats, negativeReactions, positiveReactionCount, runReactions, runReactionsText } from "../../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import { shortcomings } from "../../../../src/context/memory/gaps.ts";
import { nightlyProfileReviews, reviewTask } from "../../../../src/context/profiles/profile-jobs.ts";
import { profileReader, profileUsage } from "../../../../src/context/profiles/profiles.ts";

const at = "2030-01-02T03:04:05.000Z";
const since = "2030-01-01T00:00:00.000Z";
const profile = "ingest";
const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  syncModules({});
});

function setup(disabled: string[] = []) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at));
  const app = testApp(testHome({ modules: { disabled } }));
  apps.push(app);
  for (const id of ["r_first", "r_second", "r_third"]) {
    run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at,finished_at,user_id) values(?,?,'personal','done',?,?,?,?,?)",
      id, profile, "核对示例材料", JSON.stringify({ spec: profile }), at, at, "owner");
  }
  for (const [id, actor, emoji, polarity] of [
    ["f_owner", "owner", "THUMBSDOWN", "negative"], ["f_member", "member", "THUMBSUP", "positive"], ["f_guest", "guest", "OK", "ack"],
  ]) {
    run(app.db, "insert into feedback(id,channel,message_id,run_id,bot,on_bot,actor_id,actor_kind,emoji,polarity,at) values(?,'lark','om_example','r_first','main',1,?,?,?,?,?)",
      id, id, actor, emoji, polarity, at);
  }
  return app;
}

it("飞书开启时，记忆不足、画像统计、复盘正文和自动排期沿用原来口径", () => {
  const app = setup();
  const reader = profileReader(app);
  const handlers = vi.spyOn(points, "runFeedbackHandlers");
  const oldStats = feedbackStats(app, 30, reader.audience).byProfile.find((r) => r.key === profile)!;
  expect(oldStats.owner.negative).toBe(1);
  expect(oldStats.others.positive).toBe(1);
  expect(shortcomings(app, { since, limit: 5 }).reactions).toEqual({
    negative: negativeReactions(app, since, 5), positive: positiveReactionCount(app, since),
  });
  expect(profileUsage(app, profile).feedback30d).toEqual({ owner: oldStats.owner, others: oldStats.others, guests: oldStats.guests });
  expect(reviewTask(app, profile, since).task).toContain(`飞书里对它的回复加的表情：${runReactionsText(app, "r_first")}（确认收到类表情只表示看到了，不算好坏）`);
  expect(runReactions(app, "r_first")).toContainEqual(expect.objectContaining({ actor_kind: "owner", polarity: "negative" }));
  expect(nightlyProfileReviews(app)).toBe(1);
  expect(handlers).toHaveBeenCalled();
});

it("飞书关闭时，不再读取旧表情来生成反馈和排期，空画像维持 null", () => {
  const app = setup(["lark"]);
  expect(points.runFeedbackHandlers()).toEqual([]);
  expect(feedbackStats(app, 30).byProfile).not.toEqual([]);
  expect(shortcomings(app, { since }).reactions).toEqual({ negative: [], positive: 0 });
  expect(profileUsage(app, profile).feedback30d).toBeNull();
  expect(reviewTask(app, profile, since).task).not.toContain("飞书里对它的回复加的表情");
  expect(nightlyProfileReviews(app)).toBe(0);

  app.config.modules.disabled = [];
  syncModules(app.config);
  expect(shortcomings(app, { since }).reactions.negative).toHaveLength(1);
  expect(nightlyProfileReviews(app)).toBe(1);
});

it("多个处理者按登记顺序拼接反馈并相加计数", () => {
  const app = setup();
  const lark = points.runFeedbackHandlers().find((handler) => handler.channel === "lark")!;
  const old = feedbackStats(app, 30, profileReader(app).audience);
  const larkRow = old.byProfile.find((r) => r.key === profile)!;
  const otherReaction = { ...negativeReactions(app, since)[0], messageId: "msg_other" };
  const negative = vi.fn(() => [otherReaction]);
  const positiveCount = vi.fn(() => 2);
  const ofRun = vi.fn(() => [] as points.RunReaction[]);
  const stats = { ...old, byProfile: [{ ...larkRow, owner: { ...larkRow.owner, negative: 2 } }] };
  const scopedStats = vi.fn(() => stats);
  const unrestrictedStats = vi.fn(() => stats);
  vi.spyOn(points, "runFeedbackHandlers").mockReturnValue([{
    ...lark, channel: "other", negative, positiveCount, ofRun,
    textOfRun: (_app, id) => id === "r_first" ? "另一渠道的反馈" : "",
    stats: scopedStats, unrestrictedStats,
  }, lark]);

  expect(shortcomings(app, { since, limit: 5 }).reactions).toEqual({ negative: [otherReaction, ...negativeReactions(app, since)], positive: 3 });
  expect(negative).toHaveBeenCalledWith(app, "owner", since, 5);
  expect(positiveCount).toHaveBeenCalledWith(app, "owner", since);
  expect(profileUsage(app, profile).feedback30d).toMatchObject({
    owner: { negative: 3 }, others: { positive: 2 }, guests: { ack: 2 },
  });
  expect(unrestrictedStats).toHaveBeenCalledWith(app, 30);
  const audience = { userId: "owner", spaces: ["personal"], empty: true, ownUnscoped: false };
  profileUsage(app, profile, { userId: audience.userId, spaces: audience.spaces, audience });
  expect(scopedStats).toHaveBeenCalledWith(app, 30, audience);
  expect(reviewTask(app, profile, since).task).toContain(`另一渠道的反馈、${runReactionsText(app, "r_first")}`);
  expect(nightlyProfileReviews(app)).toBe(1);
  expect(ofRun).toHaveBeenCalledWith(app, "r_first");
});
