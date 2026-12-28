import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { moduleList } from "../../src/app/module-list.ts";
import { GLOBAL_PERMS } from "../../src/kernel/identity/permissions.ts";
import { ROUTE_RULES } from "../../src/kernel/identity/routes.ts";

// Keep the individual reasons with the audited routes. Neither table controls live access.
const document = (name: string) => readFileSync(new URL(`../../docs/v2/restructure/${name}.md`, import.meta.url), "utf8");
const categories = ["管理员", "资源主人", "可放开"];

it("内置模块全部启用时，每条本人专属接口有且只有一个判定，改权限的接口也有去向", () => {
  const routes = { ...ROUTE_RULES };
  for (const m of moduleList) Object.assign(routes, m.routes?.rules);
  const reviewed = new Map<string, string>();
  const before = document("owner").split(/^## 4\. /m)[1].split(/^## 5\. /m)[0];
  for (const [, route, kind] of before.matchAll(/^\| `(\S+ \/api\/[^`]+)` \| .+? \| (管理员|资源主人|可放开|待看) \| .+ \|\s*$/gm)) {
    expect(reviewed.has(route), route).toBe(false);
    reviewed.set(route, kind);
  }
  expect(reviewed.size).toBe(262); // Frozen phase-0 table, including ownerControls.
  const current = document("identity").split(/^## 8\. /m)[1].split(/^## /m)[0];
  const changed = new Set<string>();
  for (const [, route, kind] of current.matchAll(/^\| `(\S+ \/api\/[^`]+)` \| ([^|]+?) \| .+ \|\s*$/gm)) {
    expect(changed.has(route), route).toBe(false);
    changed.add(route);
    if (categories.includes(kind)) reviewed.set(route, kind);
    else {
      expect(reviewed.delete(route), route).toBe(true);
      if (kind === "已撤下") expect(routes[route], route).toBeUndefined();
      else {
        const key = kind.replaceAll("`", "");
        expect(routes[route], route).toEqual(key === "self" ? "self" : Object.hasOwn(GLOBAL_PERMS, key) ? { g: key } : { cap: key, at: "global" });
      }
    }
  }
  expect([...reviewed.keys()].sort()).toEqual(Object.keys(routes).filter(key => routes[key] === "owner").sort());
  for (const [route, kind] of reviewed) expect(categories, route).toContain(kind);
  for (const kind of categories) {
    const count = [...reviewed.values()].filter(k => k === kind).length;
    expect(current).toContain(`| ${kind} | ${count} |`);
  }
});
