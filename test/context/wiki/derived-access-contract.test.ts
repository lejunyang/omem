import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { one } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../src/core/users.ts";
import { setAuthFetchForTests } from "../../../src/kernel/identity/connections/providers.ts";
import { can } from "../../../src/kernel/identity/permissions.ts";
import { askFeishuAbout, setVisibility, sourceVisible } from "../../../src/kernel/identity/visibility.ts";
import { storeConnection } from "../../../src/kernel/identity/vault.ts";
import { deleteSource, getSource, upsertSource } from "../../../src/context/sources/store.ts";
import { search } from "../../../src/context/search/search.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { checkEvidence } from "../../../src/context/wiki/proposals/links.ts";
import { citedExcerpts } from "../../../src/context/wiki/verify.ts";

type App = ReturnType<typeof testApp>;
const apps: App[] = [];
const spaceId = "w2a-fixture-team";
const alice = "w2a-fixture-alice", bob = "w2a-fixture-bob";
const docText = "W2A_SYNTHETIC_SOURCE_BYTES";
afterEach(() => {
  setAuthFetchForTests(null);
  for (const app of apps.splice(0)) {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

function fixture() {
  const app = testApp();
  apps.push(app);
  testLarkConfig(app).appId = "cli_fixture_w2a";
  createSpace(app, { id: spaceId, name: "合成团队", kind: "project" });
  for (const userId of [alice, bob]) {
    createUser(app, { id: userId, name: userId, role: "member" });
    addMember(app, spaceId, userId, "editor");
    storeConnection(app, { userId, provider: "lark", accountId: "stub:" + userId, accountName: userId,
      scopes: [], accessToken: "synthetic-token:" + userId, expiresIn: 7200 });
  }
  const answers = new Map<string, boolean>([[alice, true], [bob, false]]);
  const asked: string[] = [];
  setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const userId = auth.replace(/^Bearer synthetic-token:/, "");
    if (!answers.has(userId) || !String(url).includes("/fixture-doc/members/auth")) throw new Error("unexpected fake permission call");
    asked.push(userId);
    return Response.json({ code: 0, data: { auth_result: answers.get(userId) } });
  }) as typeof fetch);
  const doc = { spaceId, kind: "doc" as const, uri: "https://tenant.example.invalid/docx/fixture-doc",
    title: "合成来源", text: docText, meta: { documentId: "fixture-doc" } };
  const sourceId = upsertSource(app, doc).id;
  setVisibility(app, sourceId, "lark-access");
  const commonId = upsertSource(app, { spaceId, kind: "note", uri: "note:w2a-fixture-common", title: "共同来源", text: "W2A_SYNTHETIC_PUBLIC_NOTE" }).id;
  return { app, sourceId, commonId, answers, asked, doc };
}

/**
 * Reference contract only. No page was created, published, indexed, exported, or read on this test path.
 * A future restricted artifact must carry its scope and usable provenance and pass the same fence
 * before any whole-artifact projection, including a cached projection from an older revision.
 */
type ProposedRelease = {
  readers: readonly string[];
  lineage: readonly { sourceId: string; hash: string }[] | null;
};
const projectedSurfaces = () => ({
  pageBody: "W2A_SYNTHETIC_BODY",
  summaryAndTitle: "W2A_SYNTHETIC_META",
  searchAndPreview: "W2A_SYNTHETIC_SEARCH",
  citationAndBacklink: "W2A_SYNTHETIC_CITE",
  historyVersion: "W2A_SYNTHETIC_HISTORY",
  savedSnapshot: "W2A_SYNTHETIC_SNAPSHOT",
});
function projectWithKnownGrant(app: App, viewer: string, release: ProposedRelease) {
  if (!can(app, viewer, "wiki.view", spaceId) || !release.readers.includes(viewer) || !release.lineage?.length) return null;
  for (const ref of release.lineage) {
    // Look only at the metadata needed here, not at source text.
    const live = one<{ hash: string; deleted_at: string | null }>(app.db, "select hash,deleted_at from sources where id=?", ref.sourceId);
    if (!live || live.deleted_at || live.hash !== ref.hash || sourceVisible(app, viewer, ref.sourceId) !== true) return null;
  }
  return projectedSurfaces();
}

it("现有晋升依据校验拒绝同空间非公开来源，核对者摘引仍按两名成员各自授权", async () => {
  const { app, sourceId, commonId, asked } = fixture();
  expect([alice, bob].map(person => can(app, person, "wiki.view", spaceId))).toEqual([true, true]);
  expect([alice, bob].map(person => sourceVisible(app, person, sourceId))).toEqual(["check", "check"]);
  expect(await askFeishuAbout(app, alice, sourceId)).toBe(true);
  expect(await askFeishuAbout(app, bob, sourceId)).toBe(false);
  expect(asked).toEqual([alice, bob]);

  expect(() => checkEvidence(app, spaceId, ["src:" + commonId])).not.toThrow();
  expect(() => checkEvidence(app, spaceId, ["src:" + sourceId])).toThrow(/不是目标空间的公开/);
  const cite = `[合成引用](src:${sourceId}#L1-L1)`;
  expect(citedExcerpts(app, cite, alice, [spaceId])).toContain(docText);
  expect(citedExcerpts(app, cite, bob, [spaceId])).toBe("");
});

it("两位成员现在都可读不是公开发布凭据；确认撤权后不得继续输出旧投影", async () => {
  const { app, sourceId, answers, asked } = fixture();
  answers.set(bob, true);
  expect(await askFeishuAbout(app, alice, sourceId)).toBe(true);
  expect(await askFeishuAbout(app, bob, sourceId)).toBe(true);
  // Current safeguards don't convert even two positive user-specific replies into a public source.
  expect(() => checkEvidence(app, spaceId, ["src:" + sourceId])).toThrow(/不是目标空间的公开/);
  const release: ProposedRelease = { readers: [alice, bob], lineage: [{ sourceId, hash: getSource(app, sourceId).hash }] };
  expect(projectWithKnownGrant(app, bob, release)).toEqual(projectedSurfaces());

  answers.set(bob, false);
  // Explicitly replay a confirmed refresh in the fixture. This is not a real-time channel callback.
  expect(await askFeishuAbout(app, bob, sourceId)).toBe(false);
  expect(asked).toEqual([alice, bob, bob]);
  expect(sourceVisible(app, bob, sourceId)).toBe(false);
  expect(citedExcerpts(app, `[合成引用](src:${sourceId})`, bob, [spaceId])).toBe("");
  expect(projectWithKnownGrant(app, bob, release)).toBeNull();
  expect(projectWithKnownGrant(app, alice, release)).toEqual(projectedSurfaces());
});

it("参考门槛：未知、旧版本、未核实历史血缘、丢失目标授权都不能当作可投影", async () => {
  const { app, sourceId, doc } = fixture();
  const scopeRelease: ProposedRelease = { readers: [alice, bob], lineage: [{ sourceId, hash: getSource(app, sourceId).hash }] };
  expect(sourceVisible(app, bob, sourceId)).toBe("check");
  expect(projectWithKnownGrant(app, bob, scopeRelease)).toBeNull();
  expect(await askFeishuAbout(app, alice, sourceId)).toBe(true);
  expect(projectWithKnownGrant(app, alice, scopeRelease)).not.toBeNull();
  expect(projectWithKnownGrant(app, alice, { ...scopeRelease, lineage: null })).toBeNull();

  expect(upsertSource(app, { ...doc, text: "W2A_SYNTHETIC_CHANGED_VERSION" }).status).toBe("updated");
  expect(projectWithKnownGrant(app, alice, scopeRelease)).toBeNull();
  const current: ProposedRelease = { ...scopeRelease, lineage: [{ sourceId, hash: getSource(app, sourceId).hash }] };
  expect(await askFeishuAbout(app, alice, sourceId)).toBe(true);
  expect(projectWithKnownGrant(app, alice, current)).not.toBeNull();
  removeMember(app, spaceId, alice);
  expect(projectWithKnownGrant(app, alice, current)).toBeNull();
  addMember(app, spaceId, alice, "editor");
  expect(await askFeishuAbout(app, alice, sourceId)).toBe(true);
  expect(projectWithKnownGrant(app, alice, current)).not.toBeNull();
  deleteSource(app, sourceId);
  expect(projectWithKnownGrant(app, alice, current)).toBeNull();
});

it("普通共同来源的无敏感合成页面仍能保存、读回并被两名成员检索", async () => {
  const { app, sourceId, commonId, answers } = fixture();
  const cite = "src:" + commonId;
  expect(() => checkEvidence(app, spaceId, [cite])).not.toThrow();
  const body = `合成回归采购规定。依据见 [共同说明](${cite})。`;
  const page = writePage(app, spaceId, "w2a-common-page", { meta: { title: "合成回归采购规定", summary: "普通团队采购说明" }, body }, { commit: false });
  expect(readPage(app, spaceId, page.slug).body.trim()).toBe(body);

  // A confirmed change for a different restricted source must not blanket-hide a normal page.
  answers.set(bob, true);
  expect(await askFeishuAbout(app, bob, sourceId)).toBe(true);
  answers.set(bob, false);
  expect(await askFeishuAbout(app, bob, sourceId)).toBe(false);
  for (const userId of [alice, bob]) {
    expect(can(app, userId, "wiki.view", spaceId)).toBe(true);
    const hits = await search(app, "采购规定", { userId, spaces: [spaceId], types: ["page"],
      routes: { fts: true, vector: false, plugins: false }, rerank: false });
    expect(hits.map(hit => hit.id)).toContain(page.id);
  }
});
