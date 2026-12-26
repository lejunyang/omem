import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { App } from "../../../src/core/app.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { registerProposalKind } from "../../../src/kernel/proposals/registry.ts";
import type { Proposal, ProposalKind } from "../../../src/kernel/proposals/types.ts";

const inputSchema = z.object({ source: z.string(), to: z.object({ level: z.literal("space"), spaceId: z.string() }),
  content: z.object({ text: z.string().min(1), draft: z.boolean().optional() }), note: z.string().optional() }).strict();

export function fixtureKind(id: string) {
  const kind: ProposalKind = {
    id, label: "笔记晋升", store: "proposals", schema: inputSchema, promotions: [{ from: "personal", to: "space" }],
    create: async (_app, input, caller): Promise<Proposal> => {
      const { to, content } = inputSchema.parse(input);
      return { ref: { kind: id, id: randomUUID() }, from: { level: "personal", userId: caller.userId, spaceId: personalSpaceId(caller.userId) },
        to, title: content.text, change: content, origin: { type: "human", userId: caller.userId, runId: caller.runId }, evidence: { refs: [] },
        state: content.draft ? "draft" : "pending", nativeState: "pending", version: "", decision: null, decided: null,
        expiresAt: null, undoUntil: null, resultRefs: [], createdAt: "" };
    },
    list: async () => ({ entries: [], next: null }), read: async () => { throw new Error("由服务读取"); },
    decision: (_app, p) => p.to?.level === "space" ? { action: "space.manage", spaceId: p.to.spaceId } : null,
    validate: async () => {}, preview: async (_app, p) => [{ label: "正文", before: null, after: p.title }],
    commit: async (app, p, _caller, action) => {
      if (action === "adopt") {
        await run(app.db, "insert into kv(key,value) values(?,?)", `test-proposal:${p.ref.id}`, p.title);
        return { resultRefs: [], undoUntil: new Date(Date.now() + 86400_000).toISOString() };
      }
      if (action === "undo") await run(app.db, "delete from kv where key=?", `test-proposal:${p.ref.id}`);
    }, summary: p => ({ text: p.title, link: null }),
  };
  registerProposalKind(null, kind);
  return kind;
}

export async function proposalUsers(app: App) {
  for (const [id, name] of [["author", "小王"], ["manager", "小林"], ["reader", "小陈"], ["stranger", "小周"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "team-a", name: "项目 A" });
  await createSpace(app, { id: "team-b", name: "项目 B" });
  await addMember(app, "team-a", "author", "editor");
  await addMember(app, "team-a", "manager", "manager");
  await addMember(app, "team-a", "reader", "reader");
  await addMember(app, "team-b", "stranger", "manager");
}

export const promotionInput = (text = "共享笔记", spaceId = "team-a") =>
  ({ source: "note-a", to: { level: "space" as const, spaceId }, content: { text } });
