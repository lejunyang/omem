import { expect, it, onTestFinished } from "vitest";
import { setSubscriptions } from "../../../../src/adapters/channels/lark/personal/chats.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { createUser } from "../../../../src/core/users.ts";
import { setChatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import { captureRoutingOf } from "../../../../src/kernel/channels/points.ts";
import { captureSpace, ownerCaptureSpaces } from "../../../../src/kernel/identity/capture-space.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { testApp, testHome } from "../../../helpers.ts";

async function fixture(disabled: string[] = []) {
  const app = await testApp(await testHome({ modules: { disabled }, lark: { capture: { space: "project-default" } } }));
  onTestFinished(() => {
    app.db.close();
    syncModules({});
  });
  return app;
}

it("飞书开启时仅本机账号使用存在的采集默认空间", async () => {
  const app = await fixture();
  const member = await createUser(app, { id: "member-a", name: "小林" });
  expect(await captureSpace(app, "lark", undefined, "owner")).toBe("personal");
  expect((await ownerCaptureSpaces(app, "lark", ["oc_unbound"])).get("oc_unbound")).toBe("personal");
  await createSpace(app, { id: "project-default", name: "项目 A" });
  expect(await captureSpace(app, "lark", "oc_unbound", "owner")).toBe("project-default");
  expect((await ownerCaptureSpaces(app, "lark", ["oc_unbound"])).get("oc_unbound")).toBe("project-default");
  expect(await captureSpace(app, "lark", "oc_unbound", member.id)).toBe("personal-member-a");
});

it("飞书关闭时没有采集路由处理者，无绑定的会话回各自个人空间", async () => {
  const app = await fixture(["lark"]);
  const member = await createUser(app, { id: "member-a", name: "小林" });
  await createSpace(app, { id: "project-default", name: "项目 A" });
  expect(captureRoutingOf("lark")).toBeNull();
  expect(await captureSpace(app, "lark", "oc_unbound", "owner")).toBe("personal");
  expect((await ownerCaptureSpaces(app, "lark", ["oc_unbound"])).get("oc_unbound")).toBe("personal");
  expect(await captureSpace(app, "lark", "oc_unbound", member.id)).toBe("personal-member-a");
});

it("飞书开启时各类已有绑定及已有副本优先于默认空间", async () => {
  const app = await fixture();
  for (const [id, name] of [["project-default", "项目 A"], ["project-bound", "项目 B"], ["project-copy", "项目 C"]])
    await createSpace(app, { id, name });
  await setChatSettings(app, "lark", "oc_bound", { spaceId: "project-bound" });
  await setChatSettings(app, "lark-watch", "oc_bound", { spaceId: "project-copy" });
  await setChatSettings(app, "lark-watch", "oc_watch", { spaceId: "project-bound" });
  await setSubscriptions(app, [{ chatId: "oc_sub", name: "项目 B 讨论", spaceId: "project-bound" }]);
  await updateSpace(app, "personal", { settings: { larkGroups: { oc_map: "project-bound" } } });
  for (const chat of ["oc_bound", "oc_copy"]) {
    await upsertSource(app, { spaceId: "project-copy", kind: "chat", uri: `lark:${chat}`, title: "项目 C 讨论", text: "讨论纪要" });
  }
  const routes = new Map([
    ["oc_bound", "project-bound"],
    ["oc_watch", "project-bound"],
    ["oc_sub", "project-bound"],
    ["oc_map", "project-bound"],
    ["oc_copy", "project-copy"],
  ]);
  expect(await ownerCaptureSpaces(app, "lark", [...routes.keys()])).toEqual(routes);
  for (const [chat, space] of routes) expect(await captureSpace(app, "lark", chat, "owner")).toBe(space);
});
