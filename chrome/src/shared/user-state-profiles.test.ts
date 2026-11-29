import { describe, expect, it } from "vitest";
import {
  cookieIdentityKey,
  createUserStateProfile,
  normalizeUserStateProfiles,
  originsFromMatchPatterns,
  patternMatchesUrl,
  storageScopeKey,
  userStateCookieUrl,
  userStateProfileMatchesUrl,
  withSingleActiveProfile
} from "./user-state-profiles.ts";
import { planUserStateStorage, recordUserStateSnapshot } from "./user-state-storage-plan.ts";

describe("user state profiles", () => {
  it("creates profiles with cookie enabled and storage disabled by default", () => {
    expect(
      createUserStateProfile({
        id: "profile-1",
        name: "User A",
        matchPatterns: ["*.example.com"],
        now: 100
      })
    ).toMatchObject({
      id: "profile-1",
      enabled: false,
      controls: {
        cookie: true,
        webStorage: false
      },
      applyMode: "patch-only",
      matchPatterns: ["*.example.com"],
      createdAt: 100,
      updatedAt: 100
    });
  });

  it("normalizes stored profiles and keeps only one enabled profile when requested", () => {
    const profiles = normalizeUserStateProfiles({
      "0": {
        id: "a",
        name: "A",
        enabled: true,
        matchPatterns: { "0": "example.com" },
        controls: { cookie: false, webStorage: true },
        applyMode: "clear-then-apply"
      },
      "1": {
        id: "b",
        name: "B",
        enabled: true,
        matchPatterns: ["bad space"]
      }
    });

    expect(profiles).toHaveLength(2);
    expect(profiles[0]).toMatchObject({
      matchPatterns: ["example.com"],
      controls: { cookie: false, webStorage: true },
      applyMode: "clear-then-apply"
    });
    expect(profiles[1].matchPatterns).toEqual([]);
    expect(withSingleActiveProfile(profiles, "b").map((profile) => profile.enabled)).toEqual([false, true]);
  });

  it("matches loose wildcard domain patterns and explicit schemes", () => {
    expect(patternMatchesUrl("*.example.com", "https://example.com/path")).toBe(true);
    expect(patternMatchesUrl("*.example.com", "https://api.example.com/path")).toBe(true);
    expect(patternMatchesUrl("https://*.example.com/api/*", "https://api.example.com/api/users")).toBe(true);
    expect(patternMatchesUrl("https://*.example.com/api/*", "http://api.example.com/api/users")).toBe(false);
    expect(patternMatchesUrl("https://*.example.com/api/*", "https://other.test/api/users")).toBe(false);
  });

  it("matches profiles against URLs and derives host permission origins", () => {
    const profile = createUserStateProfile({
      id: "profile-2",
      name: "User B",
      matchPatterns: ["example.com", "https://*.example.com/app/*", "http://localhost:*/*"],
      now: 100
    });

    expect(userStateProfileMatchesUrl(profile, "https://shop.example.com/app/home")).toBe(true);
    expect(userStateProfileMatchesUrl(profile, "http://localhost:5173/test-page.html")).toBe(true);
    expect(originsFromMatchPatterns(profile.matchPatterns)).toEqual([
      "http://example.com/*",
      "https://example.com/*",
      "https://*.example.com/*",
      "http://localhost/*"
    ]);
  });

  it("uses partition key when creating cookie identity keys", () => {
    const unpartitioned = cookieIdentityKey({
      storeId: "0",
      name: "sid",
      domain: ".example.com",
      path: "/"
    });
    const partitioned = cookieIdentityKey({
      storeId: "0",
      partitionKey: { topLevelSite: "https://shop.example", hasCrossSiteAncestor: false },
      name: "sid",
      domain: ".example.com",
      path: "/"
    });
    const samePartitionDifferentOrder = cookieIdentityKey({
      storeId: "0",
      partitionKey: { hasCrossSiteAncestor: false, topLevelSite: "https://shop.example" },
      name: "sid",
      domain: ".example.com",
      path: "/"
    });

    expect(partitioned).not.toBe(unpartitioned);
    expect(partitioned).toBe(samePartitionDifferentOrder);
    const base = { storeId: "0", name: "sid", domain: ".example.com", path: "/" };
    expect(new Set([
      base, { ...base, storeId: "1" }, { ...base, domain: "example.com" }, { ...base, path: "/app" },
      { ...base, partitionKey: { topLevelSite: "https://shop.example", hasCrossSiteAncestor: false } },
      { ...base, partitionKey: { topLevelSite: "https://shop.example", hasCrossSiteAncestor: true } }
    ].map(cookieIdentityKey)).size).toBe(6);
  });

  it("honors explicit tab ports and case-sensitive paths while permissions remain host-scoped", () => {
    const pattern = "http://APP.example:8080/Login/*";
    expect(patternMatchesUrl(pattern, "http://app.example:8080/Login/start")).toBe(true);
    expect(patternMatchesUrl(pattern, "http://app.example:8081/Login/start")).toBe(false);
    expect(patternMatchesUrl(pattern, "http://app.example:8080/login/start")).toBe(false);
    expect(patternMatchesUrl("https://app.example:443/*", "https://app.example/")).toBe(true);
    expect(patternMatchesUrl("http://app.example:*/*", "http://app.example:8081/")).toBe(true);
    expect(originsFromMatchPatterns([pattern])).toEqual(["http://app.example/*"]);
    expect(originsFromMatchPatterns([pattern], true)).toEqual(["http://app.example/*", "https://app.example/*"]);
  });

  it("includes parent-domain and ancestor-path cookies without mixing sibling paths or hosts", () => {
    const pattern = ["https://app.example.com/Account/*"];
    const cookie = { name: "sid", value: "A", domain: ".example.com", path: "/", secure: true, httpOnly: true };
    expect(userStateCookieUrl(cookie, pattern)).toBe("https://app.example.com/");
    expect(userStateCookieUrl({ ...cookie, domain: "example.com" }, pattern)).toBeUndefined();
    expect(userStateCookieUrl({ ...cookie, path: "/Accounts" }, pattern)).toBeUndefined();
    expect(userStateCookieUrl({ ...cookie, path: "/Account/Admin" }, pattern)).toBe("https://app.example.com/Account/Admin");
    expect(userStateCookieUrl(cookie, ["http://app.example.com/*"])).toBeUndefined();
  });

  it("plans clear and patch storage without borrowing a different tab or iframe's session", () => {
    const origin = "https://app.example.com";
    const profile = createUserStateProfile({ id: "a", name: "A", matchPatterns: [origin + "/*"], now: 1 });
    const legacy = { origin, topLevelSite: origin, frameUrl: origin + "/account" };
    profile.storageByScope[storageScopeKey(legacy)] = {
      scope: legacy, localStorage: { token: "old-A" }, sessionStorageByTab: { "1:0": { marker: "A" } }
    };
    recordUserStateSnapshot(profile.storageByScope, origin, 2, {
      localStorage: { token: "A" }, sessionStorage: { marker: "other tab" }
    });
    expect(planUserStateStorage(profile, origin, 1)).toEqual({
      clear: false, localStorage: { token: "A" }, sessionStorage: { marker: "A" }
    });
    expect(planUserStateStorage({ ...profile, applyMode: "clear-then-apply" }, origin, 3)).toEqual({
      clear: true, localStorage: { token: "A" }, sessionStorage: {}
    });
    expect(planUserStateStorage(profile, "https://other.example.com", 1)).toEqual({
      clear: false, localStorage: {}, sessionStorage: {}
    });
  });

  it("uses storage scope keys to keep partitioned storage separate", () => {
    expect(
      storageScopeKey({
        origin: "https://cdn.example.com",
        topLevelSite: "https://shop.example",
        frameUrl: "https://cdn.example.com/frame.html"
      })
    ).not.toBe(
      storageScopeKey({
        origin: "https://cdn.example.com",
        topLevelSite: "https://admin.example",
        frameUrl: "https://cdn.example.com/frame.html"
      })
    );
  });
});
