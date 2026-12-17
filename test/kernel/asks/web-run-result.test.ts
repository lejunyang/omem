/// <reference path="../../../web/src/env.d.ts" />
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import { expect, it, vi } from "vitest";
import RunResult from "../../../web/src/modules/runs/components/RunResult.vue";

vi.mock("../../../web/src/store.ts", () => ({ fmtTime: (s: string) => s }));
vi.mock("../../../web/src/ui/Markdown.vue", () => ({ default: { props: ["source"], template: "<p>{{ source }}</p>" } }));
vi.mock("../../../web/src/ui/RichText.vue", () => ({ default: { props: ["text"], template: "<span>{{ text }}</span>" } }));
vi.mock("@omem-ai/plugin-sdk/blocks", () => ({ renderView: vi.fn() }));
vi.mock("../../../web/src/modules/asks/components/UiPage.vue", () => ({ default: { render: () => null } }));

const suggestion = {
  id: "next", kind: "suggestion", question: "怎么继续？",
  options: [{ label: "先灰度", message: "先放量到 10%" }, { label: "全量" }],
};
function render(ask: object) {
  const app = createSSRApp(RunResult, { text: "", reply: {
    views: [{ id: "v", title: "上线计划", components: [{ type: "markdown", text: "观察两天" }] }],
    asks: [ask], interim: [],
  } });
  app.component("RouterLink", { props: ["to"], template: '<a :href="to"><slot /></a>' });
  return renderToString(app);
}

it("shows cards without a text answer, linking only pending choices to the original card", async () => {
  const open = await render({ ...suggestion, status: "pending" });
  expect(open).toContain("上线计划");
  expect(open).toContain("观察两天");
  expect(open).toContain("先放量到 10%");
  expect(open).toContain('href="/ui/next"');
  const done = await render({ ...suggestion, status: "answered", choice: 0, answer: "先灰度" });
  expect(done).toContain("已选");
  expect(done.match(/先灰度/g)).toHaveLength(1);
  expect(done).toContain("全量");
  expect(done).not.toContain("/ui/next");
  const closed = await render({ ...suggestion, status: "cancelled", lapsed: "计划改期" });
  expect(closed).toContain("计划改期");
  expect(closed).toContain("先放量到 10%");
  expect(closed).not.toContain("/ui/next");
});
