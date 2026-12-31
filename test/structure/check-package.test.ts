import { expect, it } from "vitest";
import { checkPackage } from "../../scripts/restructure/check-package.ts";

const name = "@omem-ai/app";
const sql = ["schema/postgres/migrations/0301.sql", "schema/postgres/modules/demo/0001.sql", "schema/mysql/migrations/1-example.sql", "schema/mysql/modules/demo/0001.sql"];
const tracked = [...sql, "src/cli.ts", "plugins/demo/web/index.html", "plugins/headless/server.ts"];
const assets = [
  ...sql,
  "dist/src/kernel/db/baseline.sql", "dist/drivers/postgres/baseline-check.json",
  "dist/packages/plugin-sdk/telemetry.js", "dist/packages/plugin-sdk/otlp.js",
  "web/dist/index.html", "web/dist/plugins/_sdk/omem.js", "web/dist/plugins/_sdk/omem.css",
  "web/dist/plugins/demo/index.html",
];
const paths = [
  ...assets, "dist/src/cli.js", "dist/plugins/headless/server.js",
  "dist/schema/mysql/columns.json", "dist/schema/postgres/columns.json", "schema/postgres/baseline.sql",
  "drivers/mysql/package.json", "drivers/mysql/package-lock.json", "schema/mysql/baseline.sql", "schema/mysql/compat.sql", "schema/mysql/triggers.sql",
  "drivers/postgres/package.json", "drivers/postgres/package-lock.json", "scripts/startlux/pyproject.toml",
];
const app = (missing?: string) => ({ name, files: paths.filter(path => path !== missing).map(path => ({ path })) });

it("accepts both npm report shapes without requiring a page for a server-only plugin", () => {
  expect(checkPackage([app()], name, tracked)).toBe(paths.length);
  expect(checkPackage({ [name]: app() }, name, tracked)).toBe(paths.length);
});

it.each(assets)("rejects a package missing %s even if another package includes it", path => {
  const other = { name: "other", files: [{ path }] };
  expect(() => checkPackage([other, app(path)], name, tracked)).toThrow(path);
});
