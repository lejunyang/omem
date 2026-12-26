import { testApp } from "../../../helpers.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { saveReqs } from "../../../../src/context/items/work/requirements.ts";
export const words = ["退款 refundPayment json_extract", "事务 sqlQuery sync_key", "权限 accessToken user_id", "页面 wikiPage source_id", "订单 orderTotal item_count"];
export const queries = ["退款", "refundPayment", "json_extract", "sqlQuery", "refund", "refun", "订单 事务", "accessToken user_id", "wikiPage", "不存在的词 zzznone", ""];
export async function seedTextFixture(app: Awaited<ReturnType<typeof testApp>>) {
    const sources: string[] = [], memories: string[] = [], requirements: string[] = [];
    const save = (ops: Parameters<typeof saveReqs>[1]) => saveReqs(app, ops, { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "project-a" });
      for (const id of ["project-a", "project-b"]) await createSpace(app, { id, name: id, kind: "project" });
      for (let i = 0; i < 120; i++) {
        const spaceId = i % 2 ? "project-b" : "project-a", text = words[i % words.length];
        sources.push((await upsertSource(app, { spaceId, kind: i % 3 ? "doc" : "note", uri: `fixture-${i}`, title: `${text} ${i}`, text: `# ${text}\n${text} ${"业务正文 ".repeat(i % 7 + 1)}\n## 第二节\n${words[(i + 2) % words.length]}` })).id);
        await writePage(app, spaceId, `guide-${i}`, { meta: { title: `${text} ${i}`, summary: text, asks: [`怎样检查${text}`] }, body: `${text} ${"说明 ".repeat(i % 9 + 1)}` }, { commit: false });
        memories.push((await remember(app, { spaceId, kind: "fact", subject: `${text} ${i}`, content: `${text} ${"结论 ".repeat(i % 6 + 1)}`, asks: [`怎样核对${text}`], tags: ["标签"], createdBy: "user" })).id);
        requirements.push((await save([{ op: "add", kind: "page", title: `${text} ${i}`, body: text, acceptance: `核对${text}` }])).done[0].id);
      }
    return { sources, memories, requirements };
}
