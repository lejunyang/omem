import { afterEach, beforeEach, expect, it } from "vitest";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { recordFinding } from "../../../../src/context/sources/findings.ts";
import { ingestPrecheckContext } from "../../../../src/context/sources/intake/ingest-context.ts";
import { setReadingPace } from "../../../../src/context/sources/intake/reading-pace.ts";
import { writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { getSource, upsertSource, type Source } from "../../../../src/context/sources/store.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let source: Source;
const userId = "lin", spaceId = "project";
const writer = { userId, by: "ingest", runId: null };
const batch = () => [{ sourceId: source.id, from: 2, to: 4, version: source.updatedAt }];

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: spaceId, name: "项目 A" });
  await createUser(app, { id: userId, name: "小林" });
  await addMember(app, spaceId, userId, "editor");
  const { id } = await upsertSource(app, { spaceId, kind: "chat", uri: "lark:oc_project", title: "项目 A",
    text: "小林：周五验收\n小王：我来联调\n小陈：收到\n小王：几点开始？\n小赵：两点" });
  source = await getSource(app, id);
  const authors = [["lin", "小林"], ["wang", "小王"], ["chen", "小陈"], ["wang", "小王"], ["zhao", "小赵"]];
  for (const [index, [sender, name]] of authors.entries()) {
    await run(app.db, `insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms)
      values(?,'oc_project',?,?,?,'user',?,'x',?)`, `om_${index}`, source.id, index + 1, `ou_${sender}`, name, Date.now());
  }
});
afterEach(() => app.db.close());

it("群画像、发言人、事项现状和最近整理结果按本批取，未触发的临时条件也带原文", async () => {
  const refs = [`src:${source.id}#L1-L2`];
  await writeProfileFact(app, { subject: "chat:oc_project", aspect: "kind", text: "临时项目群", refs }, writer);
  await writeProfileFact(app, { subject: "chat:oc_project", aspect: "purpose", text: "协调上线", refs }, writer);
  await writeProfileFact(app, { subject: "person:ou_wang", aspect: "role", text: "负责接口", refs }, writer);
  await recordFinding(app, { kind: "deadline", summary: "周五验收", refs }, writer);
  await upsertItem(app, undefined, { userId, spaceId, title: "确认上线时间", detail: "已完成联调", sourceRefs: refs }, "user");
  await setReadingPace(app, source, userId, null, { tier: "follow", hours: 24, reason: "上线前", condition: "有人提到回滚" });
  const result = await ingestPrecheckContext(app, batch(), {
    userId, scope: [spaceId], readingTiers: { [source.id]: { mode: "auto", tier: "normal", reason: "近两周发过言" } },
  });
  expect(result.chat).toContain("临时项目群");
  expect(result.chat).toContain("协调上线");
  expect(result.people).toMatch(/本人是小林.*\n.*小王.*负责接口.*小陈/);
  expect(result.people).not.toContain("小赵");
  expect(result.items).toMatch(/确认上线时间.*已完成联调/);
  expect(result.findings).toContain("周五验收");
  expect(result.pace).toMatch(/normal.*近两周发过言.*有人提到回滚/);
  const subset = await ingestPrecheckContext(app, batch(), { userId, scope: [spaceId], copyLines: { [source.id]: [2, 4] } });
  expect(subset.people).toContain("小王");
  expect(subset.people).not.toContain("小陈");
});

it("成员的轻判只列运行范围内自己能读的未结事项", async () => {
  const item = { userId, spaceId, sourceRefs: [`src:${source.id}#L2`] };
  await upsertItem(app, undefined, { ...item, title: "验收清单" }, "user");
  await upsertItem(app, undefined, { ...item, title: "他人的私事", userId: "owner", spaceId: "personal" }, "user");
  await upsertItem(app, undefined, { ...item, title: "无权访问", spaceId: "personal" }, "user");
  await upsertItem(app, undefined, { ...item, title: "另一个空间", spaceId: "personal-lin" }, "user");
  await upsertItem(app, undefined, { ...item, title: "已结束", status: "done" }, "user");
  await upsertItem(app, undefined, { ...item, title: "工作线", kind: "line" }, "user");
  const result = await ingestPrecheckContext(app, batch(), { userId, scope: [spaceId] });
  expect(result.items).toContain("验收清单");
  expect(result.items).not.toMatch(/他人的私事|无权访问|另一个空间|已结束|工作线/);
  const full = await ingestPrecheckContext(app, batch(), { userId, scope: null });
  expect(full.items).toContain("另一个空间");
  expect(full.items).not.toMatch(/他人的私事|无权访问/);
});
