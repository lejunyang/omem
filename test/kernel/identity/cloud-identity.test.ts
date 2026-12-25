import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { clearBearerCache, registerAuthenticator } from "../../../src/kernel/identity/login/authenticators.ts";
import { cloudIdentityChallenge, cloudWhoami } from "../../../src/kernel/identity/login/cloud-identity.ts";
import { manifestSchema } from "../../../src/kernel/modules/plugins/registry.ts";
import { updateUser } from "../../../src/core/users.ts";
import { resolveRemote } from "../../../src/app/cli/remote-client.ts";
import { testApp } from "../../helpers.ts";

afterEach(clearBearerCache);

it("validates the fictional plugin's cloud identity and command declarations", () => {
  const manifest = { id: "sample", name: "示例插件", cloudIdentity: { command: "printenv SAMPLE_CREDENTIAL", authenticator: "sample-login", commands: ["sample-query"] }, permissions: { authenticators: ["sample-login"] } };
  expect(manifestSchema.parse(manifest).cloudIdentity).toEqual(manifest.cloudIdentity);
  for (const cloudIdentity of [
    { ...manifest.cloudIdentity, authenticator: "other-login" },
    { ...manifest.cloudIdentity, command: "" },
    { ...manifest.cloudIdentity, commands: ["sample-query;write"] },
  ]) expect(manifestSchema.safeParse({ ...manifest, cloudIdentity }).success).toBe(false);
});

it("recognizes an existing person, reports expiry and consumes only this source's probe id", async () => {
  const app = await testApp();
  await updateUser(app, "owner", { email: "owner@example.com" });
  const expires = Date.now() + 60_000;
  const unregister = registerAuthenticator({ id: "sample-login", label: "示例身份", claims: t => t.startsWith("sample-"),
    verify: async t => t === "sample-valid" ? { externalId: "sample-person", name: "小王", email: "owner@example.com", emailVerified: true, expiresAt: expires } : null });
  const id = randomUUID();
  let received: string | undefined;
  const release = cloudIdentityChallenge(id, { app, authenticator: "sample-login", expires, receive: who => { received = who.userId; } });
  try {
    await expect(cloudWhoami(app, "sample-invalid", id)).rejects.toThrow("有效身份");
    expect(await cloudWhoami(app, "sample-valid", id)).toMatchObject({ authenticator: "sample-login", userId: "owner", expiresAt: new Date(expires).toISOString() });
    expect(received).toBe("owner");
    await expect(cloudWhoami(app, "sample-valid", id)).rejects.toThrow("已结束或已使用");
    await expect(cloudWhoami(app, "oct_ticket")).rejects.toThrow("有效身份");
  } finally { release(); unregister(); app.db.close(); }
});

it("keeps the run ticket separate from the independently obtained identity", () => {
  expect(resolveRemote({ url: "https://omem.example.com" }, { OMEM_RUN_TICKET: "oct_example", OMEM_AUTH_CMD: "printenv SAMPLE_CREDENTIAL", OMEM_TOKEN: "old" })).toMatchObject({
    credential: { kind: "cmd", command: "printenv SAMPLE_CREDENTIAL" }, runTicket: "oct_example",
  });
});
