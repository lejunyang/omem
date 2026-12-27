import { mkdirSync, renameSync, rmdirSync } from "node:fs";
import { expect, it } from "vitest";
import { configPath, loadConfig, saveConfig } from "../../../../src/core/config.ts";
import { choiceOf, chooseFilter, forgetFilters } from "../../../../src/kernel/identity/capture/filters.ts";
import { addFilter } from "../../../context/sources/filter/fixture.ts";
import { testApp } from "../../../helpers.ts";

it("清理插件设置时保存失败，保留处理规则、顺序和个人选择，重试后再一起清除", async () => {
  const app = await testApp();
  const filter = addFilter(app, {});
  try {
    app.config.materials.order = ["other:keep", filter.key];
    await chooseFilter(app, "owner", filter.key, { on: false });
    await saveConfig(app.config, app.home);
    const before = structuredClone(app.config.materials);
    const file = configPath(app.home);
    renameSync(file, file + ".saved");
    mkdirSync(file);
    await expect(forgetFilters(app, "fixture")).rejects.toThrow();
    expect(app.config.materials).toEqual(before);
    expect(await choiceOf(app, "owner", filter.key)).toMatchObject({ on: false });

    rmdirSync(file);
    renameSync(file + ".saved", file);
    await forgetFilters(app, "fixture");
    expect(app.config.materials.filters).toEqual({});
    expect(app.config.materials.order).toEqual(["other:keep"]);
    expect(loadConfig(app.home).materials).toEqual(app.config.materials);
    expect(await choiceOf(app, "owner", filter.key)).toBeUndefined();
  } finally {
    filter.stop();
    app.db.close();
  }
});
