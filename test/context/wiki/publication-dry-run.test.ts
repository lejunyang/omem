import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../src/core/users.ts";
import { setAuthFetchForTests } from "../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../src/kernel/identity/vault.ts";
import { can } from "../../../src/kernel/identity/permissions.ts";
import { askFeishuAbout, setVisibility, sourceVisible } from "../../../src/kernel/identity/visibility.ts";
import { getSource, upsertSource } from "../../../src/context/sources/store.ts";
import { pageExists } from "../../../src/context/wiki/store.ts";
import {
  dryRunWikiPublication, wikiPublicationDraftVersion, type WikiPublicationDraft, type WikiPublicationReview,
} from "../../../src/context/wiki/publication-dry-run.ts";

type App = ReturnType<typeof testApp>;
const apps: App[] = [];
const spaceId = "publication-fixture-team";
const publisher = "w2b-alice", reader = "w2b-bob";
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
  testLarkConfig(app).appId = "cli_fixture_w2b";
  createSpace(app, { id: spaceId, name: "合成团队", kind: "project" });
  for (const id of [publisher, reader]) {
    createUser(app, { id, name: id, role: "member" });
    addMember(app, spaceId, id, id === publisher ? "editor" : "reader");
  }
  const ordinary = { spaceId, uri: "note:w2b-fixture", kind: "note" as const, title: "合成普通来源", text: "SYNTHETIC_COMMON_SOURCE" };
  const sourceId = upsertSource(app, ordinary).id;
  const draft: WikiPublicationDraft = { spaceId, slug: "fixture-page", title: "合成标题", summary: "合成摘要", body: `合成正文与[依据](src:${sourceId})。` };
  const reviewFor = (source: string, payload = draft): WikiPublicationReview => {
    const row = getSource(app, source);
    return { publisherId: publisher, draftVersion: wikiPublicationDraftVersion(payload),
      audience: { kind: "local-wiki", readerIds: [reader, "owner", publisher] },
      lineage: { kind: "verified", sources: [{ sourceId: row.id, hash: row.hash, updatedAt: row.updatedAt }] } };
  };
  return { app, sourceId, ordinary, draft, reviewFor, review: reviewFor(sourceId) };
}

it("普通团队页满足预审，两名成员和已有主人都在显式受众内；无落盘、审批、副作用或飞书查询", () => {
  const { app, draft, review } = fixture();
  const events: string[] = [];
  app.events.on("event", e => events.push(e.type));
  const snapshot = () => ({
    pages: all(app.db, "select id from pages"),
    cites: all(app.db, "select page_id,source_id from page_cites"),
    access: all(app.db, "select source_id,allowed from source_access"),
    audit: all(app.db, "select id,action from audit_events"),
  });
  const before = snapshot();
  expect(dryRunWikiPublication(app, publisher, draft, review)).toEqual({ outcome: "allowed" });
  expect(snapshot()).toEqual(before);
  expect(events).toEqual([]);
  expect(pageExists(app, spaceId, draft.slug)).toBe(false);
});

it("两名团队成员的飞书来源授权不对称，甚至后来暂时都能读，也不是团队普通可发布依据", async () => {
  const { app, draft, reviewFor } = fixture();
  const id = upsertSource(app, { spaceId, uri: "https://tenant.example.invalid/docx/w2b-fixture-doc", kind: "doc",
    title: "合成条件来源", text: "SYNTHETIC_CONDITIONAL_SOURCE", meta: { documentId: "w2b-fixture-doc" } }).id;
  setVisibility(app, id, "lark-access");
  for (const person of [publisher, reader]) storeConnection(app, { userId: person, provider: "lark", accountId: "stub:" + person,
    accountName: person, scopes: [], accessToken: "synthetic-token:" + person, expiresIn: 7200 });
  const grants = new Map([[publisher, true], [reader, false]]);
  const asked: string[] = [];
  setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
    const actor = new Headers(init?.headers).get("authorization")?.replace(/^Bearer synthetic-token:/, "") ?? "";
    if (!grants.has(actor) || !String(url).includes("/w2b-fixture-doc/members/auth")) throw new Error("unexpected fake ACL call");
    asked.push(actor);
    return Response.json({ code: 0, data: { auth_result: grants.get(actor) } });
  }) as typeof fetch);

  const payload = { ...draft, body: `合成正文。[条件来源](src:${id})。` };
  const proof = reviewFor(id, payload);
  expect(sourceVisible(app, reader, id)).toBe("check");
  expect(dryRunWikiPublication(app, publisher, payload, proof)).toEqual({ outcome: "blocked", reason: "source-not-ordinary" });
  expect(asked).toEqual([]);
  expect(await askFeishuAbout(app, publisher, id)).toBe(true);
  expect(await askFeishuAbout(app, reader, id)).toBe(false);
  expect(dryRunWikiPublication(app, publisher, payload, proof)).toEqual({ outcome: "blocked", reason: "source-not-ordinary" });
  grants.set(reader, true);
  expect(await askFeishuAbout(app, reader, id)).toBe(true);
  expect(dryRunWikiPublication(app, publisher, payload, proof)).toEqual({ outcome: "blocked", reason: "source-not-ordinary" });
  expect(asked).toEqual([publisher, reader, reader]);
  expect(pageExists(app, spaceId, draft.slug)).toBe(false);
});

it("没有可复核的审核、受众、来源或未在血缘登记的引用时不准入", () => {
  const { app, draft, review } = fixture();
  const decide = (value: WikiPublicationReview | null) => dryRunWikiPublication(app, publisher, draft, value);
  expect(decide(null)).toEqual({ outcome: "blocked", reason: "review-unknown" });
  expect(decide({ ...review, audience: { kind: "unknown" } })).toEqual({ outcome: "blocked", reason: "audience-unknown" });
  expect(decide({ ...review, lineage: { kind: "unknown" } })).toEqual({ outcome: "blocked", reason: "lineage-unknown" });
  expect(decide({ ...review, lineage: { kind: "verified", sources: [] } })).toEqual({ outcome: "blocked", reason: "lineage-unknown" });
  const another = { ...draft, summary: "另有[未确认来源](src:fixture-unknown-source)" };
  expect(dryRunWikiPublication(app, publisher, another, { ...review, draftVersion: wikiPublicationDraftVersion(another) }))
    .toEqual({ outcome: "blocked", reason: "unproved-citation" });
});

it("审核之后扩张目标受众、缩小受众或作者失去权限，一律重新评估", () => {
  const { app, draft, review } = fixture();
  const newcomer = createUser(app, { id: "w2b-unreviewed", name: "合成新成员", role: "member" }).id;
  expect(dryRunWikiPublication(app, publisher, draft, review)).toEqual({ outcome: "allowed" });
  addMember(app, spaceId, newcomer, "reader");
  expect(dryRunWikiPublication(app, publisher, draft, review)).toEqual({ outcome: "blocked", reason: "audience-changed" });
  removeMember(app, spaceId, newcomer);
  removeMember(app, spaceId, reader);
  expect(dryRunWikiPublication(app, publisher, draft, review)).toEqual({ outcome: "blocked", reason: "audience-changed" });
  expect(dryRunWikiPublication(app, "owner", draft, review)).toEqual({ outcome: "blocked", reason: "publisher" });
  removeMember(app, spaceId, publisher);
  expect(dryRunWikiPublication(app, publisher, draft, review)).toEqual({ outcome: "blocked", reason: "publisher" });
});

it.each([
  ["只改标题", { title: "后来改了标题" }],
  ["只改摘要", { summary: "后来改了摘要" }],
  ["只改正文", { body: "后来改了正文" }],
  ["另一路径", { slug: "fixture-other-page" }],
] as const)("冻结版本不接受%s", (_, change) => {
  const { app, draft, review } = fixture();
  expect(dryRunWikiPublication(app, publisher, { ...draft, ...change }, review))
    .toEqual({ outcome: "blocked", reason: "draft-changed" });
});

it("稿件没变，依据版本变化也必须重新审核", () => {
  const { app, draft, review, ordinary, sourceId } = fixture();
  expect(dryRunWikiPublication(app, publisher, draft, review)).toEqual({ outcome: "allowed" });
  expect(upsertSource(app, { ...ordinary, text: "SYNTHETIC_UPDATED_SOURCE" })).toEqual({ id: sourceId, status: "updated" });
  expect(dryRunWikiPublication(app, publisher, draft, review)).toEqual({ outcome: "blocked", reason: "source-version-changed" });
});

it("即使是同空间普通来源，也不覆盖某个 Wiki 读者的材料读取限制", () => {
  const { app, draft, review } = fixture();
  run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?, 'sources.view', 'space', ?, 'deny', ?, 'owner')",
    reader, spaceId, "2026-12-19T00:00:00.000Z");
  expect(can(app, reader, "wiki.view", spaceId)).toBe(true);
  expect(can(app, reader, "sources.view", spaceId)).toBe(false);
  expect(dryRunWikiPublication(app, publisher, draft, review)).toEqual({ outcome: "blocked", reason: "source-access-not-confirmed" });
});

it.each(["per-reader-copy", "explicit-restriction-without-doc-id", "space-restriction-without-doc-id"] as const)(
  "来源不能证实为普通材料时阻断：%s", (mode) => {
    const { app, draft, reviewFor } = fixture();
    const id = upsertSource(app, { spaceId, kind: "doc", uri: "fixture:" + mode, title: "合成资料", text: "SYNTHETIC_UNPROVEN_EVIDENCE",
      meta: mode === "per-reader-copy" ? { perReader: true, capturedBy: publisher } : {} }).id;
    if (mode === "explicit-restriction-without-doc-id") run(app.db, "update sources set visibility='lark-access' where id=?", id);
    if (mode === "space-restriction-without-doc-id") updateSpace(app, spaceId, { settings: { larkAccess: true } });
    const payload = { ...draft, body: `合成正文。[依据](src:${id})。` };
    expect(dryRunWikiPublication(app, publisher, payload, reviewFor(id, payload))).toEqual({ outcome: "blocked", reason: "source-not-ordinary" });
  },
);
