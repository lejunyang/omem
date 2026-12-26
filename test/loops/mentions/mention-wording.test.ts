import { expect, it } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { mentionTitle, ownerText, plainIds, pointText } from "../../../src/loops/mentions/wording.ts";
import { testApp } from "../../helpers.ts";

const group = { chatKind: "group" as const, chatName: "项目 A 讨论群", senderName: "小王" };

it("puts a reminder's title together: who, where, then the point as plain words", () => {
  expect(mentionTitle(group, "退款按未发货行算，可以直接回。")).toBe("小王 在「项目 A 讨论群」找你：退款按未发货行算，可以直接回");
  expect(mentionTitle(group, "周三能不能上线", true)).toBe("小王 在「项目 A 讨论群」找你，要你定：周三能不能上线");
  expect(mentionTitle({ ...group, chatKind: "p2p" }, "约周五评审")).toBe("小王 私聊找你：约周五评审");
  // Nothing usable for a point: the title ends at who and where.
  expect(mentionTitle(group, "")).toBe("小王 在「项目 A 讨论群」找你");
  expect(mentionTitle(group, "---")).toBe("小王 在「项目 A 讨论群」找你");
  expect(mentionTitle(group, "问口径", false, ["小王", "小林"])).toBe("小王、小林 在「项目 A 讨论群」找你：问口径");
  // Markdown, citations and line breaks do not reach a title; names with underscores do.
  expect(pointText("**结论**：见 [案例页](src:s1#L3)，按 `order_line` 算\n第二行")).toBe("结论：见 案例页，按 order_line 算 第二行");
  expect(pointText("一".repeat(60)).length).toBeLessThanOrEqual(40);
});

it("cleans what is plainly not for the owner out of a handler's text, and leaves what it says", async () => {
  const app = await testApp();
  app.config.webUrl = "https://omem.example.test";
  const item = await upsertItem(app, undefined, { spaceId: "personal", title: "退款改造：按商品行退" }, "user");
  const r = await createRun(app, { userId: "owner", kind: "agent", title: "有人找你：小王", notBefore: new Date(Date.now() + 86400_000).toISOString(), input: { spec: "assistant", task: "" } });
  const text = ["---", "", `小王问退款口径，属于事项 ${item.id}，上次处理见 ${r.id}，另有 i0zzzzzzzz0123456789。`, "", `依据见[案例页](src:${item.id}#L3) 和 \`${item.id}\`。`, "", "[原消息](src:s1#L9)", "", "---"].join("\n");
  const out = await ownerText(app, text);
  expect(out.startsWith("小王问退款口径")).toBe(true);
  expect(out).toContain(`[退款改造：按商品行退](https://omem.example.test/#/items/${item.id})`);
  expect(out).toContain(`[那次处理的记录](https://omem.example.test/#/runs/${r.id})`);
  // An id nothing is found for goes; one inside a link or code stays as written.
  expect(out).not.toContain("i0zzzzzzzz0123456789");
  expect(out).toContain(`(src:${item.id}#L3)`);
  expect(out).toContain(`\`${item.id}\``);
  expect(out).not.toContain("[原消息]");
  expect(out).not.toContain("---");
  // A link to the message inside a sentence is the handler's own citation: kept.
  expect(await ownerText(app, "他问的是这句（[原消息](src:s1#L9)），按未发货行算。")).toContain("[原消息](src:s1#L9)");
  // Without a web address the title stands alone.
  app.config.webUrl = "";
  expect(await plainIds(app, `见 ${item.id}`)).toBe("见 「退款改造：按商品行退」");
  app.db.close();
});
