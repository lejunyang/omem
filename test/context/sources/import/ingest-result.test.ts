import { afterAll, beforeAll, expect, it } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { recordChange } from "../../../../src/context/items/changes/changes.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { ingestKept, ingestResult } from "../../../../src/context/sources/intake/ingest-result.ts";
import { writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { createRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { testApp } from "../../../helpers.ts";

let app: ReturnType<typeof testApp>;
beforeAll(() => { app = testApp(); });
afterAll(() => app.db.close());

const userId = "owner", spaceId = "personal", title = "项目 A 验收";
const batch = () => createRun(app, { kind: "ingest", userId, spaceId, title }).id;
const empty = { mine: false, facts: false, alert: false, profile: false };

it("只补画像的批次仍算读空，新增和合并引用都算改过画像", async () => {
  const source = upsertSource(app, { spaceId, kind: "chat", uri: "lark:oc_project", title, text: "群里对验收进度\n申请验收在群里说" });
  const fact = { subject: "chat:oc_project", aspect: "purpose", text: "跟进项目 A 验收" };
  const first = batch();
  await writeProfileFact(app, { ...fact, refs: [`src:${source.id}#L1`] }, { userId, runId: first, by: "ingest" });
  const next = batch();
  const result = await callTool({ app, spaceId, userId, runId: next, role: "ingest", actor: "agent", tools: null, spaces: null },
    "update_profile", { ...fact, refs: [`src:${source.id}#L2`] });
  expect(result.isError, result.text).toBe(false);
  for (const id of [first, next]) {
    expect(ingestResult(app, id)).toEqual({ ...empty, profile: true });
    expect(ingestKept(app, id)).toBe(false);
  }
});

it("提醒同时计入本人和提醒两题，静默通知不计入", () => {
  const runId = batch();
  notify(app, { userId, runId, title, urgency: "silent" }, { push: false });
  expect(ingestResult(app, runId)).toEqual(empty);
  notify(app, { userId, runId, title, urgency: "normal" }, { push: false });
  expect(ingestResult(app, runId)).toEqual({ ...empty, mine: true, alert: true });
  expect(ingestKept(app, runId)).toBe(true);
});

it("同一批记下事实和事项变化，两题都计入，工作线变化不计入", () => {
  const runId = batch();
  for (const kind of ["line", "todo"] as const) {
    const item = upsertItem(app, undefined, { userId, spaceId, title, kind }, "user");
    recordChange(app, { itemId: item.id, runId, origin: "follow", type: "deadline", summary: "验收推迟到周五" });
    if (kind === "line") expect(ingestResult(app, runId)).toEqual(empty);
  }
  remember(app, { runId, spaceId, kind: "fact", content: "项目 A 的验收日期改到周五。" });
  expect(ingestResult(app, runId)).toEqual({ ...empty, mine: true, facts: true });
  expect(ingestKept(app, runId)).toBe(true);
});

it("跟进把补充的变化并进旧记录时，本批算涉及本人，连续读空仍按原来的规则算", () => {
  const item = upsertItem(app, undefined, { userId, spaceId, title, kind: "todo" }, "user");
  const change = { itemId: item.id, origin: "follow", source: "meeting:demo", type: "deadline", summary: "验收推迟" } as const;
  const first = recordChange(app, { ...change, runId: batch() })!;
  const runId = batch();
  const merged = recordChange(app, { ...change, runId, detail: "改到周五验收" })!;
  expect(merged).toMatchObject({ id: first.id, updated: true });
  setRunOutput(app, runId, { followChanges: [merged.id] });
  expect(ingestResult(app, runId)).toEqual({ ...empty, mine: true });
  expect(ingestKept(app, runId)).toBe(false);
});
