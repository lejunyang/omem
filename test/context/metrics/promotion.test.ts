import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { matchingDefinitions } from "../../../src/context/metrics/definitions.ts";
import { getSource, sourceText } from "../../../src/context/sources/store.ts";
import { replaceWorkFile, undoWorkFile, workGuard, writeWorkFile } from "../../../src/context/sources/work.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const app of apps.splice(0)) app.db.close(); });
const path = "数据/口径/示例系统/订单.md";
const body = "# 订单\n\n- 系统：示例系统\n- 种类：表\n- 别名：db.orders、下单\n- 最近确认：2026-12-13\n\n## 字段和取值\norder_id：订单号。\n\n## 怎么查\nis_test = 0。";
function workSetup() {
  const app = testApp(); apps.push(app);
  createSpace(app, { id: "project-a", name: "项目 A" });
  return app;
}

it("查重边界按对象和别名归一化，一次返回全部撞名目标", () => {
  const app = workSetup();
  const a = writeWorkFile(app, { spaceId: "project-a", path, text: body });
  const b = writeWorkFile(app, { spaceId: "project-a", path: "数据/口径/示例系统/客户.md", text: "# 客户\n- 别名：users" });
  expect(matchingDefinitions(app, "project-a", ["ORDERS", "schema.users"]).map(d => d.id)).toEqual(expect.arrayContaining([a.id, b.id]));
  expect(matchingDefinitions(app, "project-a", ["下单"])[0].id).toBe(a.id);
});

it("带守卫替换只写确认版本，目标改动或新占路径返回 409", () => {
  const app = workSetup();
  const result = replaceWorkFile(app, { spaceId: "project-a", path, text: body, expected: null });
  const expected = workGuard(app, result.id);
  expect(() => replaceWorkFile(app, { spaceId: "project-a", path, text: body, expected: null })).toThrow(/已变化/);
  writeWorkFile(app, { spaceId: "project-a", path, text: `${body}\n新字段。` });
  expect(() => replaceWorkFile(app, { spaceId: "project-a", path, text: body, expected })).toThrow(/正文已变化/);
  expect(sourceText(app, result.id)).toContain("新字段");
});

it("受限撤销恢复合入前全文或删除新文件，重写回相同正文也拒绝撤销", () => {
  const app = workSetup();
  const result = writeWorkFile(app, { spaceId: "project-a", path, text: body });
  const before = { title: getSource(app, result.id).title, text: body };
  replaceWorkFile(app, { spaceId: "project-a", path, text: `${body}\n新字段。`, expected: workGuard(app, result.id) });
  undoWorkFile(app, { spaceId: "project-a", path, before, expected: workGuard(app, result.id) });
  expect(sourceText(app, result.id)).toBe(body);
  const expected = workGuard(app, result.id);
  writeWorkFile(app, { spaceId: "project-a", path, text: `${body}\n别人改动。` });
  writeWorkFile(app, { spaceId: "project-a", path, text: body });
  expect(() => undoWorkFile(app, { spaceId: "project-a", path, before: null, expected })).toThrow(/已被修改/);
  undoWorkFile(app, { spaceId: "project-a", path, before: null, expected: workGuard(app, result.id) });
  expect(getSource(app, result.id).deletedAt).not.toBeNull();
});
