import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { one } from "../../../src/core/db.ts";
import { createSpace, getSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { findPersonalSkill, personalSkillsDir } from "../../../src/context/skills/personal-skills.ts";
import { findSkill, readSkillFile, spaceSkillNames } from "../../../src/kernel/agent/prompt/specs.ts";
import { getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { testApp } from "../../helpers.ts";

const personal = { description: "我的周报", body: "私稿：只记录我自己的安排。", files: { "references/steps.md": "按项目汇总" } };
const shared = { to: "project-a", description: "团队周报", body: "先列进度，再列风险。", note: "统一项目进度的写法" };

describe("技能分享归 skills 后的 HTTP 入口", () => {
  let app: Awaited<ReturnType<typeof testApp>>;
  let server: Awaited<ReturnType<typeof startServer>>;
  let tokens: Record<string, string>;
  const post = (user: string, url: string, payload: Record<string, unknown>) => server.inject({ method: "POST", url, headers: { authorization: `Bearer ${tokens[user]}` }, payload });
  const save = (files = personal.files) => server.inject({ method: "PUT", url: "/api/my/skills/weekly", headers: { authorization: `Bearer ${tokens.editor}` }, payload: { ...personal, files } });
  const card = async () => (await listAsks(app, { userId: "lead", status: "pending" })).find(a => a.handler === "skill-share")!;
  const state = (id: string) => one(app.db, "select status from profile_proposals where id=?", id);
  const offer = async (body = shared.body) => {
    const response = await post("editor", "/api/my/skills/weekly/share", { ...shared, body });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().id as string;
  };
  const accept = (id: string) => post("lead", `/api/asks/${id}/answer`, { choice: 0 });

  beforeEach(async () => {
    app = await testApp();
    await createUser(app, { id: "editor", name: "提议人", role: "member" });
    await createUser(app, { id: "lead", name: "管理者", role: "member" });
    await createSpace(app, { id: "project-a", name: "项目 A" });
    await addMember(app, "project-a", "editor", "editor");
    await addMember(app, "project-a", "lead", "manager");
    await setAssist(app, { defaults: { skills: true } });
    tokens = Object.fromEntries(await seqMap(["editor", "lead", "owner"], async user => [user, await createApiToken(app, user)]));
    server = await startServer(app, { port: 0, quiet: true });
    const response = await save();
    expect(response.statusCode, response.body).toBe(200);
  });
  afterEach(async () => { await server.close(); app.db.close(); });

  it.each(["改动", "删除"])("源附件%s后旧版本不能采纳，个人副本保留", async change => {
    const id = await offer(), old = await card();
    if (change === "改动") {
      const response = await save({ "references/steps.md": "新版说明" });
      expect(response.statusCode, response.body).toBe(200);
    } else rmSync(join(personalSkillsDir(app, "editor"), "weekly", "references/steps.md"));
    const response = await accept(old.id);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error).toMatch(/个人技能已更改|原版本/);
    expect(await state(id)).toEqual({ status: "pending" });
    expect((await getAsk(app, old.id)).status).toBe("pending");
    expect(findPersonalSkill(app, "editor", "weekly")).not.toBeNull();
    expect(findSkill(app, "weekly")).toBeNull();
    expect(spaceSkillNames((await getSpace(app, "project-a")).settings)).not.toContain("weekly");
  });

  it("源技能删除后旧卡不能发布已经不存在的版本", async () => {
    const id = await offer(), old = await card();
    const removed = await server.inject({ method: "DELETE", url: "/api/my/skills/weekly", headers: { authorization: `Bearer ${tokens.editor}` } });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await accept(old.id)).statusCode).toBe(409);
    expect(await state(id)).toEqual({ status: "pending" });
    expect(findSkill(app, "weekly")).toBeNull();
  });

  it("重提替换原提议，旧卡失效，新卡按新版正文和附件采纳", async () => {
    const id = await offer(), old = await card();
    const saved = await save({ "references/steps.md": "新版说明" });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await offer("先写结论，再列风险。")).toBe(id);
    const latest = await card();
    expect(latest.id).not.toBe(old.id);
    expect((await getAsk(app, old.id)).status).toBe("cancelled");
    expect(latest.question).toContain("新版说明");
    expect((await accept(old.id)).statusCode).toBe(409);
    const accepted = await accept(latest.id);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(await state(id)).toEqual({ status: "applied" });
    expect(findSkill(app, "weekly")?.body).toContain("先写结论，再列风险。");
    expect(readSkillFile(app, "weekly", "references/steps.md")).toBe("新版说明");
    expect(findPersonalSkill(app, "editor", "weekly")).toBeNull();
  });

  it("管理者的公开详情和发布版只含确认的团队内容，不含个人私稿", async () => {
    const id = await offer(), review = await card();
    const detail = await server.inject({ url: `/api/ui/${review.id}`, headers: { authorization: `Bearer ${tokens.lead}` } });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().ask.question).toContain(shared.body);
    expect(detail.body).not.toContain(personal.body);
    const context = (await one<{ context: string }>(app.db, "select context from asks where id=?", review.id))!;
    expect(JSON.parse(context.context)).toMatchObject({ handler: "skill-share", shareProposal: id, noCard: true });
    const accepted = await accept(review.id);
    expect(accepted.statusCode, accepted.body).toBe(200);
    const published = await server.inject({ url: "/api/library-files/skill/weekly", headers: { authorization: `Bearer ${tokens.owner}` } });
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json().raw).toContain(shared.description);
    expect(published.json().raw).toContain(shared.body);
    expect(published.body).not.toContain(personal.body);
    expect(findPersonalSkill(app, "editor", "weekly")).toBeNull();
    expect(spaceSkillNames((await getSpace(app, "project-a")).settings)).toContain("weekly");
  });
});

it.each(["schema", "review", "apply"])("skills/share/%s.ts 可以作为原生入口单独加载", file => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `await import('./src/context/skills/share/${file}.ts'); console.log('loaded')`], { encoding: "utf8", windowsHide: true });
  expect(output.trim()).toBe("loaded");
});
