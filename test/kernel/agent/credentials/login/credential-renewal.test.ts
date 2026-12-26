import { posixIt, app, add, until } from "../credentials-fixture.ts";
import { expect, vi } from "vitest";
import { getInteraction, recordInteraction } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { all, run } from "../../../../../src/core/db.ts";
import { linkIdentity } from "../../../../../src/core/users.ts";
import { credentialHold, credentialLoginPending, expireCommandCredential, inviteCredential, renewOrLogin, startCredentialLogin, tickCredentialRefreshes, usableCredential } from "../../../../../src/kernel/agent/credentials/credentials.ts";
import { requireCredential } from "../../../../../src/kernel/agent/credentials/credential-registry.ts";
import type { CredentialDef, CredentialStep } from "../../../../../packages/plugin-sdk/credential.ts";

// How a login that renews itself keeps doing so, and what the person is asked for when it cannot.
const kind = "sample:sso", MINUTE = 60_000;
const hold = (id = "ann") => credentialHold(app, id, kind);
const cards = async () => (await all<{ id: string; title: string; body: string; link: string | null; context: string }>(app.db, "select id, title, body, link, context from notifications order by rowid"))
  .map(({ context, ...n }) => ({ ...n, loginKind: (JSON.parse(context) as { loginKind?: string }).loginKind }));
const set = (id: string, expiresAt: number, refreshAt = expiresAt) => run(app.db, "update credential_holds set expires_at=?, refresh_at=? where user_id=? and kind=?", expiresAt, refreshAt, id, kind);

/** Logs everyone in at once; from then on a login waits until `finish`, with a link that lives for `expiresInSec`. */
async function setUp(people = ["ann"], step: Partial<CredentialStep> = {}) {
  const refresh = vi.fn<NonNullable<CredentialDef["refresh"]>>(async () => ({ expiresAt: Date.now() + 120 * MINUTE }));
  const ends: { ok(): void; fail(e: Error): void }[] = [];
  let waits = false;
  const login = vi.fn<CredentialDef["login"]>(async (ctx, show) => {
    if (waits) {
      show({ url: "https://auth.example.test/device", code: "TEST-1234", ...step } as CredentialStep);
      await new Promise<void>((ok, fail) => { ends.push({ ok, fail }); });
    }
    return { user: ctx.userId, expiresAt: Date.now() + 60 * MINUTE };
  });
  await add({ refresh, login });
  for (const id of people) await startCredentialLogin(app, id, kind);
  waits = true;
  login.mockClear();
  return { refresh, login, ends };
}

posixIt("重新登录没人完成：还能用、能续签的登录照旧在用，续签接着走", async () => {
  const { refresh, ends } = await setUp();
  await startCredentialLogin(app, "ann", kind);
  ends[0]!.fail(new Error("设备码过期"));
  await until(() => !credentialLoginPending(app, "ann", kind));
  expect((await hold()).state).toBe("logged-in");
  expect(await usableCredential(app, "ann", kind)).toBe(true);
  expect(await tickCredentialRefreshes(app, Date.now() + 1)).toBe(1);
  expect(refresh).toHaveBeenCalledOnce();
  expect((await hold()).error).toBeUndefined();
});

posixIt("有人的登录还在等他完成：别人到期的照常续签", async () => {
  const { refresh, ends } = await setUp(["ann", "bob"]);
  await startCredentialLogin(app, "ann", kind);
  for (const id of ["ann", "bob"]) await set(id, Date.now() + MINUTE, Date.now() - 1);
  expect(await tickCredentialRefreshes(app)).toBe(1);
  expect(refresh.mock.calls.map(([ctx]) => ctx.userId)).toEqual(["bob"]);
  ends[0]!.ok();
  await until(() => !credentialLoginPending(app, "ann", kind));
});

posixIt("运行要用时先续签：续上就用；一时续不上说正在续；到期很久或被拒绝才请他登录", async () => {
  const { refresh, login, ends } = await setUp();
  await set("ann", Date.now() - MINUTE);
  expect(await renewOrLogin(app, "ann", kind)).toEqual({ done: true });
  expect(login).not.toHaveBeenCalled();

  await set("ann", Date.now() - MINUTE);
  refresh.mockRejectedValueOnce(new Error("network"));
  expect(await renewOrLogin(app, "ann", kind)).toEqual({ renewing: true });
  expect(login).not.toHaveBeenCalled();
  expect(await cards()).toEqual([]);

  await set("ann", Date.now() - 16 * MINUTE);
  refresh.mockRejectedValueOnce(new Error("network"));
  expect(await renewOrLogin(app, "ann", kind)).toMatchObject({ url: "https://auth.example.test/device" });
  ends[0]!.ok();
  await until(() => !credentialLoginPending(app, "ann", kind));

  await set("ann", Date.now() - MINUTE);
  refresh.mockResolvedValueOnce(null);
  expect(await renewOrLogin(app, "ann", kind)).toMatchObject({ url: "https://auth.example.test/device" });
  ends[1]!.ok();
  await until(() => !credentialLoginPending(app, "ann", kind));
});

posixIt("只有助手说这份登录失效了：马上续签一次，续签前照用；命令自己报的才先停用", async () => {
  const { refresh } = await setUp();
  const m = requireCredential(kind);
  await expireCommandCredential(app, "ann", m, true, Date.now() + 1, true);
  expect(await usableCredential(app, "ann", kind)).toBe(true);
  expect(await tickCredentialRefreshes(app, Date.now() + 1)).toBe(1);
  expect(refresh).toHaveBeenCalledOnce();
  await expireCommandCredential(app, "ann", m, true, Date.now() + 1000);
  expect(await usableCredential(app, "ann", kind)).toBe(false);
  expect((await hold()).state).toBe("logged-in");
  expect(await cards()).toEqual([]);
});

posixIt("AI 借用了本人的登录：一周提一次，卡片上是按钮，不提前要链接", async () => {
  const { login } = await setUp([]);
  const m = requireCredential(kind), ask = () => inviteCredential(app, "ann", m, "none", { command: "示例 AI", applyUrl: null, borrowedAi: true });
  await ask();
  await ask();
  expect(await cards()).toMatchObject([{ title: "示例授权 可以换成你自己的登录", loginKind: kind, link: "#/account?login=sample%3Asso" }]);
  await run(app.db, "update credential_holds set notified = ? where user_id='ann'", JSON.stringify({ covered: "2026-01-01" }));
  await ask();
  expect(await cards()).toHaveLength(2);
  expect(login).not.toHaveBeenCalled();
});

posixIt("登录卡写链接能用几分钟；过期后同一张卡片给按钮，本人点了链接换到这张卡片上", async () => {
  const { ends } = await setUp([], { expiresInSec: 300 });
  await linkIdentity(app, "ann", "lark", "ou_ann", { kind: "alias" });
  await linkIdentity(app, "bob", "lark", "ou_bob", { kind: "alias" });
  await startCredentialLogin(app, "ann", kind);
  expect((await cards())[0]).toMatchObject({ link: "https://auth.example.test/device", body: expect.stringContaining("链接 5 分钟内有效") });
  ends[0]!.fail(new Error("二维码失效"));
  // Said that it failed, then the link is taken off the first card.
  await until(async () => { const seen = await cards(); return seen.length === 2 && seen[0]!.link === null; });
  const ended = (await cards())[1]!;
  expect(ended).toMatchObject({ title: "示例授权 没有登录成功", loginKind: kind });
  expect((await cards())[0]!.link).toBeNull();

  const id = await recordInteraction(app, { messageId: "om_login", chatId: null, conversationId: null, runId: null, purpose: "credential-login", allowed: [],
    payload: { kind, notificationId: ended.id, userId: "ann" } });
  const press = (who: string) => handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: "om_login" }, action: { tag: "button", value: { action: "credential-login" } } });
  expect((await press("ou_bob")).toast.type).toBe("error");
  expect(credentialLoginPending(app, "ann", kind)).toBe(false);
  expect((await press("ou_ann")).toast.type).toBe("info");
  await until(async () => (await cards()).length === 3);
  const fresh = (await all<{ context: string }>(app.db, "select context from notifications order by rowid desc limit 1"))[0]!;
  expect(JSON.parse(fresh.context).replaces).toBe(ended.id);
  expect((await cards())[2]).toMatchObject({ link: "https://auth.example.test/device" });
  expect((await press("ou_ann")).toast.content).toContain("正在登录中");
  expect((await getInteraction(app, id))?.status).toBe("open");
  ends[1]!.ok();
  await until(() => !credentialLoginPending(app, "ann", kind));
  expect((await cards()).at(-1)).toMatchObject({ title: "示例授权 已登录", link: null });
});
