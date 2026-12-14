import { testApp } from "../../../helpers.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { insertEntry } from "../../../../src/context/sources/shared/entries.ts";
import { hitFilter } from "../../../../src/kernel/identity/visibility.ts";
import { search, type SearchOptions } from "../../../../src/context/search/search.ts";
import { closeReadProcess } from "../../../../src/context/search/read-process.ts";

export type App = ReturnType<typeof testApp>;

/**
 * 小王 shares a note from his own space with 示例商城; 小林 reads 示例商城, 小周 does not, 小陈
 * manages it. 小王's space also holds a note that was never shared.
 */
export function entriesFixture() {
  const app = testApp();
  for (const [id, name] of [["wang", "小王"], ["lin", "小林"], ["zhou", "小周"], ["chen", "小陈"]]) createUser(app, { id, name });
  createSpace(app, { id: "shop", name: "示例商城" });
  createSpace(app, { id: "shop-ops", name: "示例商城运营" });
  addMember(app, "shop", "wang", "editor");
  addMember(app, "shop", "lin", "reader");
  addMember(app, "shop", "chen", "manager");
  addMember(app, "shop-ops", "lin", "reader");
  const own = personalSpaceId("wang");
  const original = upsertSource(app, { spaceId: own, kind: "note", uri: "notes/refund-flow.md", title: "退款流程笔记",
    text: "# 退款流程\n先核对订单状态\n退款审核通过后提交退款单\n## 备注\n大额退款要二次确认" });
  const sibling = upsertSource(app, { spaceId: own, kind: "note", uri: "notes/private.md", title: "私人备忘", text: "退款审核的私人备忘，不分享" });
  const team = upsertSource(app, { spaceId: "shop", kind: "note", uri: "shop/rules.md", title: "商城规则", text: "退款审核由客服发起" });
  const share = (spaceId = "shop", sourceId = original.id) => insertEntry(app, { spaceId, sourceId, proposalId: null, createdBy: "wang" });
  return { app, own, original, sibling, team, share };
}

/** What an entry point does: the person's spaces, their usual source check, entries on. */
export const find = (app: App, userId: string, opts: Partial<SearchOptions> = {}, query = "退款审核") =>
  search(app, query, { userId, spaces: ["shop"], types: ["chunk"], record: false, visible: hitFilter(app, userId), entries: true, ...opts });

export const done = (app: App) => { closeReadProcess(app); app.db.close(); };
