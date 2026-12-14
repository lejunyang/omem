import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { one, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { accessToken } from "../../../../src/kernel/identity/connections/connections.ts";
import { setConnectionSharing, shareCandidates, sharedConnectionOwner } from "../../../../src/kernel/identity/connections/connection-sharing.ts";
import { externalHolderId, externalIdOf, isExternalHolder } from "../../../../src/kernel/identity/connections/holders.ts";
import { GrantRejected, registerLoginProvider } from "../../../../src/kernel/identity/connections/providers.ts";
import { markShareable } from "../../../../src/kernel/identity/connections/shareable-providers.ts";
import { findConnection, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { testApp } from "../../../helpers.ts";

/** What the Feishu grant used before the kernel stopped importing it (`isGuestUserId`). */
const oldIsGuest = (userId: string) => userId.startsWith("lark:");

describe("external holders of a connection (holders.ts)", () => {
  it("names a holder the way the Feishu grant always did, and reads the platform's id back", () => {
    expect(externalHolderId("lark", "ou_abc")).toBe("lark:ou_abc");
    expect(externalIdOf("lark:ou_abc", "lark")).toBe("ou_abc");
    expect(externalIdOf("lark:ou_abc", "plat")).toBeNull();
    expect(externalIdOf("lark:", "lark")).toBeNull();
    expect(externalIdOf("ann", "lark")).toBeNull();
    for (const id of ["lark:ou_abc", "lark:on_x", "owner", "ann", "ann-2", "svc-peer", "u1abc", "personal"]) expect(isExternalHolder(id), id).toBe(oldIsGuest(id));
  });

  describe("with a platform", () => {
    const app = testApp();
    createUser(app, { name: "小安", id: "ann" });
    const undo = [
      registerLoginProvider({ id: "plat", label: "示例平台", channel: "plat", unavailable: () => null, refresh: async () => { throw new GrantRejected("invalid_grant"); } }),
      markShareable("plat"),
    ];
    afterAll(() => { for (const u of undo) u(); app.db.close(); });
    const holder = externalHolderId("plat", "x_1");
    const notices = (userId: string) => one<{ n: number }>(app.db, "select count(*) n from notifications where user_id = ?", userId)!.n;

    it("does not tell an external holder that their connection needs authorizing again; a user hears it", async () => {
      for (const userId of [holder, "ann"]) {
        storeConnection(app, { userId, provider: "plat", accountId: "x_1", accountName: "小周", scopes: [], accessToken: "at", refreshToken: "rt", expiresIn: 60, refreshExpiresIn: 3600 });
        await expect(accessToken(app, userId, "plat")).rejects.toThrow(/重新授权/);
        expect(findConnection(app, userId, "plat")!.status).toBe("expired");
      }
      expect(notices(holder)).toBe(0);
      expect(notices("ann")).toBe(1);
    });

    it("never shares with an external holder, nor lists one among the members", () => {
      storeConnection(app, { userId: "owner", provider: "plat", accountId: "o", accountName: "本人", scopes: [], accessToken: "at_o" });
      // A row under a holder id in users would still not count as a member.
      run(app.db, "insert into users(id,name,role,status,created_at) values(?,?,'member','active',?)", holder, "小周", new Date().toISOString());
      expect(shareCandidates(app, "owner").map((u) => u.id)).toEqual(["ann"]);
      expect(() => setConnectionSharing(app, "owner", "plat", { scope: "members", members: [holder] })).toThrow(/共享对象/);
      setConnectionSharing(app, "owner", "plat", { scope: "all" });
      expect(sharedConnectionOwner(app, "ann", "plat")).toBe("owner");
      expect(sharedConnectionOwner(app, holder, "plat")).toBeNull();
    });
  });

  it("the kernel no longer imports the Feishu grant links", () => {
    const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith(".ts") ? [join(dir, f)] : []);
    const offenders = files("src/kernel").filter((f) => /identity\/grants\.ts|connections\/grants\.ts/.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});
