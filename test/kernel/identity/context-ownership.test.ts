import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, personalSpaceId, updateUser } from "../../../src/core/users.ts";
import { contextLevels, spaceContext } from "../../../src/kernel/identity/context-ownership.ts";
import { decisionMakers } from "../../../src/kernel/identity/decisions.ts";
import { personalSpaceOwner } from "../../../src/kernel/identity/space-jobs.ts";
import { checkShareTarget, shareRefsOutside, SHARE_ALL } from "../../../src/context/skills/share/review.ts";
import { remember } from "../../../src/context/memory/store.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

it("uses the recorded holder even for a personal space with a nonstandard id", async () => {
  const app = await testApp();
  apps.push(app);
  const user = (await createUser(app, { id: "reader", name: "成员" })).id;
  const id = (await createSpace(app, { id: "notes", name: "个人笔记", kind: "personal" })).id;
  await run(app.db, "update spaces set owner_id=? where id=?", user, id);
  const decide = () => decisionMakers(app, { action: "space.manage", spaceId: id });
  expect(await spaceContext(app, "memory", id)).toEqual({ level: "personal", userId: user });
  expect(await personalSpaceOwner(app, id)).toBe(user);
  expect(await decide()).toEqual([user]);
  await updateUser(app, user, { disabled: true });
  expect(await decide()).toEqual([]);
  expect(await spaceContext(app, "memory", "missing")).toBeNull();
});

it("distinguishes a working space from a private copy of a rule or an agent", async () => {
  const app = await testApp();
  apps.push(app);
  const team = (await createSpace(app, { id: "personal-project", name: "项目 A" })).id;
  expect(await spaceContext(app, "rule", team)).toMatchObject({ level: "space", spaceId: team });
  expect(await personalSpaceOwner(app, team)).toBeNull();
  // 每个人自己的规则也是一种归属，见 rules.user_id。
  expect(contextLevels.rule).toEqual(["personal", "space", "library"]);
  expect(await spaceContext(app, "agentSpec", team)).toBeNull();
  expect(contextLevels.agentSpec).toEqual(["library"]);
  expect(contextLevels.skill).toEqual(["personal", "space", "library"]);
  expect(contextLevels.memory).not.toContain("library");
});

it("keeps personal evidence out of a shared skill even when its author can read both spaces", async () => {
  const app = await testApp();
  apps.push(app);
  const mine = personalSpaceId("owner");
  const team = (await createSpace(app, { id: "team", name: "项目 A" })).id;
  const checkout = (await createSpace(app, { id: "checkout", name: "工作区", kind: "worktree" })).id;
  const ref = async (spaceId: string) => "mem:" + (await remember(app, { kind: "fact", spaceId, content: "项目 A 每周一汇总。" })).id;
  const privateRef = await ref(mine);
  const both = privateRef + " " + await ref(team);
  for (const target of [team, SHARE_ALL]) expect(await shareRefsOutside(app, both, target)).toEqual([privateRef]);
  for (const id of [checkout, mine, "missing"]) await expect(() => checkShareTarget(app, "owner", id)).rejects.toThrow("团队空间");
});
