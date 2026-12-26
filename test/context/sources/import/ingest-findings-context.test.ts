import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { createRun, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { one, run } from "../../../../src/core/db.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome } from "../../../helpers.ts";
import { ingestChatContext } from "../../../../src/context/sources/intake/ingest-context.ts";
import { profileFacts, retractProfileFactAs } from "../../../../src/context/sources/profiles.ts";
import { ingestReadRanges, upsertSource } from "../../../../src/context/sources/store.ts";
import { openBatch } from "./results/opened.ts";

/** What 整理 is told about a chat before it reads the new lines (docs/v2/context/source-findings.md), on the real ACP path. */
describe("ingest task: the chat's profile, people, items and last findings", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-ingest-context-"));
  const prompts = join(home, "prompts.jsonl");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", FAKE_PROMPT_LOG: prompts } }] },
    sessions: { background: { enabled: false } },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(() => server.close());
  const promptLog = () => existsSync(prompts) ? readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean).map((s) => JSON.parse(s) as string) : [];

  const lines = ["[2026-12-01 10:00] 小王: 退款接口周五联调", "[2026-12-01 10:01] 小林: 好，我来对接口", "[2026-12-01 10:02] 小王: 周五前给文档"];
  const team = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_refund", title: "退款改造群", text: lines.join("\n") });
  const quiet = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_quiet", title: "茶水间", text: "[2026-12-01 10:00] 小林: 有人要咖啡吗" });
  for (const [i, sender, name] of [[1, "ou_wang", "小王"], [2, "ou_lin", "小林"], [3, "ou_wang", "小王"]] as const)
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values(?,?,?,?,?,'user',?,'x',?)", `om_${i}`, "oc_refund", team.id, i, sender, name, Date.now());
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values('om_q','oc_quiet',?,1,'ou_lin','user','小林','x',?)", quiet.id, Date.now());
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('wang@example.com','小王','ou_wang',?)", new Date().toISOString());
  const owner: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner", role: "ingest" };
  const item = await upsertItem(app, undefined, { spaceId: "personal", title: "退款改造上线" }, "user");
  const closed = await upsertItem(app, undefined, { spaceId: "personal", title: "旧的退款需求" }, "user");
  await upsertItem(app, closed.id, { status: "done" }, "user");

  it("lists the people of the batch with their subject even before anything is on record, and what the chat lacks", async () => {
    // The owner and the bot wrote too, and the owner @-ed someone who did not speak: the owner is left out, the bot is no person.
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,mentions,create_ms) values('om_o','oc_refund',?,4,'ou_owner','owner','本人','x',?,?)",
      team.id, JSON.stringify([{ id: "ou_zhao", name: "小赵" }, { id: "ou_ghost", name: "谁" }]), Date.now());
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values('om_b','oc_refund',?,5,'cli_bot','app','机器人','x',?)", team.id, Date.now());
    await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('zhao@example.com','小赵','ou_zhao',?)", new Date().toISOString());
    const text = await ingestChatContext(app, [team.id], { [team.id]: 1 }, { userId: "owner", scope: ["personal"] });
    expect(text).toContain("这个群还没有用途（purpose）和类型（kind）：这批看得出就用 update_profile 补上（subject chat:oc_refund）");
    // Being @-ed counts twice a message: 小赵 (one @) comes before 小林 (one message).
    expect(text).toContain("这批里的人（update_profile 的 subject 照抄，record_findings 的 people 用 open_id；还没有画像的也列出）：\n- 小王 person:wang@example.com（open_id ou_wang，发言 2 条）：还没有画像\n- 小赵 person:zhao@example.com（open_id ou_zhao，发言 0 条，被 @ 1 次）：还没有画像\n- 小林 person:ou_lin（发言 1 条）：还没有画像");
    expect(text).not.toMatch(/本人 person|ou_owner|ou_ghost|cli_bot/);
  });

  it("lists what is on record, each part capped", async () => {
    for (const [tool, args] of [
      ["update_profile", { subject: "chat:oc_refund", aspect: "kind", text: "退款改造的项目群", refs: [`src:${team.id}#L1-L3`] }],
      ["update_profile", { subject: "person:ou_wang", aspect: "role", text: "退款接口的后端", refs: [`src:${team.id}#L1-L1`] }],
      ["record_findings", { findings: [{ kind: "deadline", summary: "退款接口定在周五联调", refs: [`src:${team.id}#L1-L2`], item_id: item.id, topic: "退款接口" }, { kind: "info", summary: "旧需求提了一句", refs: [`src:${team.id}#L3-L3`], item_id: closed.id }] }],
    ] as const) {
      const r = await callTool(owner, tool, args);
      expect(r.isError, r.text).toBe(false);
    }
    const text = await ingestChatContext(app, [team.id, quiet.id], { [team.id]: 1 }, { userId: "owner", scope: ["personal"] });
    expect(text).toContain(`### 材料 ${team.id}「退款改造群」`);
    expect(text).toMatch(/群画像：\n- pf\w+ \[kind\] 退款改造的项目群/);
    expect(text).toContain("这个群还没有用途（purpose）：");
    expect(text).toMatch(/- 小王 person:wang@example.com（open_id ou_wang，发言 2 条）\n {2}- pf\w+ \[role\] 退款接口的后端/);
    expect(text).toContain(`这个群已关联的开着的事项：\n- ${item.id}「退款改造上线」`);
    expect(text).not.toContain(closed.id + "「");
    expect(text).toMatch(/这个群最近的整理结果（新的在前）：\n(- sf.*\n)?- sf\w+ \[deadline\] 退款接口定在周五联调（事项 /);
    // The quiet chat has nothing on record but its one speaker. Another space's run is not given this space's profile.
    expect(text).toContain(`### 材料 ${quiet.id}「茶水间」\n这个群还没有用途（purpose）和类型（kind）`);
    expect(await ingestChatContext(app, [team.id], {}, { userId: "owner", scope: ["elsewhere"] })).not.toContain("群画像");
  });

  it("tells the next batch what was once written wrong about the chat or its people", async () => {
    const [role] = await profileFacts(app, "owner", "person:wang@example.com");
    await retractProfileFactAs(app, role.id, "owner", "小王是前端，不是后端");
    const text = await ingestChatContext(app, [team.id], { [team.id]: 1 }, { userId: "owner", scope: ["personal"] });
    expect(text).toContain("以前记错过的（别再这样记）：\n- 小王 person:wang@example.com [role] 曾记成「退款接口的后端」→ 标为有误：小王是前端，不是后端");
    expect(text).toContain("- 小王 person:wang@example.com（open_id ou_wang，发言 2 条）：还没有画像");
  });

  it("goes into the ingest run's task, and the run counts as a batch of the chat when it ends", async () => {
    // A chat the assistant linked to the item: this batch has findings of the chat, none about the item.
    const linked = await upsertItem(app, undefined, { spaceId: "personal", title: "退款对账" }, "user");
    await addMaterials(app, linked.id, [{ kind: "source", ref: team.id }], "owner", "agent");
    const queued = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理新材料（1）", input: { sourceIds: [team.id], sourceStarts: { [team.id]: 2 } } });
    await run(app.db, `insert into source_findings(id,source_id,chat_id,kind,summary,refs,people,run_id,"by",created_at,updated_at) values('sf_batch',?,'oc_refund','info','闲聊','[]','[]',?,'ingest',?,?)`,
      team.id, queued.id, new Date().toISOString(), new Date().toISOString());
    await openBatch(app, queued.id);
    const done = await waitForRun(app, queued.id);
    expect(done.error).toBeNull();
    const prompt = promptLog().find((p) => p.includes("新进入的材料"))!;
    expect(prompt).toContain("## 群的背景");
    expect(prompt).toContain("退款改造的项目群");
    expect(prompt).toContain(`${item.id}「退款改造上线」`);
    expect(prompt).toContain(`${linked.id}「退款对账」`);
    expect(await one(app.db, "select state, empty_batches, last_batch from item_chat_follow where item_id = ? and chat_id = 'oc_refund'", linked.id)).toEqual({ state: "active", empty_batches: 1, last_batch: queued.id });
    // The lines this batch read are on record, so 事项收尾 takes them from its findings (items/expiry.ts).
    expect(await ingestReadRanges(app, team.id, "owner")).toEqual([[2, 3]]);
  });
});
