import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, expect, it } from "vitest";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { presentHits } from "../../../../src/context/search/present.ts";
import { setRerankerForTests } from "../../../../src/context/search/rerank.ts";
import { entriesFixture, find, done, type App } from "./entries-fixture.ts";

/**
 * What an entry hit carries outward: the whole hit, what presentHits shows and what the reranker
 * reads. A document not yet checked for this reader shows its title and nothing of its body, not even
 * a heading; a file kept in someone's own folders shows its file name, not the folders.
 */
const apps: App[] = [];
afterEach(() => { apps.splice(0).forEach(done); setRerankerForTests(null); });
afterEach(() => new Promise<void>(r => setImmediate(r)));
const setup = async () => { const f = await entriesFixture(); apps.push(f.app); return f; };

/** Search with the reranker on, keeping the passages it was given. */
async function findRead(app: App, userId: string) {
  let passages: string[] = [];
  app.config.rerank.enabled = true;
  setRerankerForTests((_q, p) => ((passages = p), p.map(() => 0.5)));
  const hits = await find(app, userId);
  return { hits, passages, presented: await presentHits(app, hits, "退款审核") };
}

it("a Feishu document not yet checked: no heading of its body in the hit, the display or the reranker's text", async () => {
  const { app, own, share } = await setup();
  const doc = await upsertSource(app, { spaceId: own, kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_budget", title: "退款方案",
    text: "# 退款审核\n## 内部预算金额一百万元\n退款审核要附上预算说明", meta: { documentId: "doc_budget" } });
  await setVisibility(app, doc.id, "lark-access");
  const entry = await share("shop", doc.id);
  const { hits, passages, presented } = await findRead(app, "lin");
  const hit = hits.find(h => h.sourceId === entry.id)!;
  expect(hit).toMatchObject({ title: "退款方案", path: "", access: "check" });
  expect(passages.length).toBeGreaterThanOrEqual(2);
  for (const shown of [hits, presented, passages]) expect(JSON.stringify(shown)).not.toContain("预算");
  expect(presented.find(h => h.sourceId === entry.id)!.display).toMatchObject({ title: "退款方案", place: "" });
});

it("a file from someone's own folders: the file name and symbol, never the folders, in the hit, the display or the reranker's text", async () => {
  const { app, own, share } = await setup();
  const config = await upsertSource(app, { spaceId: own, kind: "code", uri: "private-notes/refund.json", title: "private-notes/refund.json",
    text: '{\n  "说明": "退款审核由客服发起",\n  "上限": 100\n}' });
  const code = await upsertSource(app, { spaceId: own, kind: "code", uri: "private-notes/refund-rules.ts", title: "private-notes/refund-rules.ts",
    text: "/** 退款审核的金额上限 */\nexport function refundLimit() {\n  return 100;\n}\n" });
  const configEntry = await share("shop", config.id), codeEntry = await share("shop", code.id);
  const { hits, passages, presented } = await findRead(app, "lin");
  expect(hits.find(h => h.sourceId === configEntry.id)).toMatchObject({ title: "refund.json", path: "refund.json", uri: `src:${configEntry.id}` });
  expect(hits.find(h => h.sourceId === codeEntry.id)).toMatchObject({ title: "refund-rules.ts", path: "refund-rules.ts#refundLimit", uri: `src:${codeEntry.id}` });
  expect(passages.some(p => p.startsWith("refund-rules.ts#refundLimit\n"))).toBe(true);
  for (const shown of [hits, presented, passages]) expect(JSON.stringify(shown)).not.toContain("private-notes");
  // 小王's own search of his space, entries off: his files as they are.
  const mine = await find(app, "wang", { spaces: [own], entries: false });
  expect(mine.find(h => h.sourceId === code.id)).toMatchObject({ title: "private-notes/refund-rules.ts", path: "private-notes/refund-rules.ts#refundLimit" });
});

it("a # in a file name stays part of the name: the folders go, the whole name and symbol stay", async () => {
  const { app, own, share } = await setup();
  const config = await upsertSource(app, { spaceId: own, kind: "code", uri: "private-notes/refund#draft.json", title: "private-notes/refund#draft.json",
    text: '{\n  "说明": "退款审核由客服发起"\n}' });
  const code = await upsertSource(app, { spaceId: own, kind: "code", uri: "private-notes/refund#draft.ts", title: "private-notes/refund#draft.ts",
    text: "/** 退款审核的金额上限 */\nexport function refundLimit() {\n  return 100;\n}\n" });
  // A title that is the tail of the kept path.
  const tail = await upsertSource(app, { spaceId: own, kind: "code", uri: "archive/private-notes/plan#v2.json", title: "private-notes/plan#v2.json",
    text: '{\n  "退款审核": "二次确认"\n}' });
  const [configEntry, codeEntry, tailEntry] = await seqMap([config, code, tail], s => share("shop", s.id));
  const { hits, passages, presented } = await findRead(app, "lin");
  expect(hits.find(h => h.sourceId === configEntry.id)).toMatchObject({ title: "refund#draft.json", path: "refund#draft.json" });
  expect(hits.find(h => h.sourceId === codeEntry.id)).toMatchObject({ title: "refund#draft.ts", path: "refund#draft.ts#refundLimit" });
  expect(hits.find(h => h.sourceId === tailEntry.id)).toMatchObject({ title: "plan#v2.json", path: "plan#v2.json" });
  expect(presented.find(h => h.sourceId === codeEntry.id)!.display.place).toBe("refund#draft.ts#refundLimit");
  expect(passages.some(p => p.startsWith("refund#draft.ts#refundLimit\n"))).toBe(true);
  for (const shown of [hits, presented, passages]) {
    expect(JSON.stringify(shown)).not.toContain("private-notes");
    expect(JSON.stringify(shown)).not.toContain("archive/");
  }
});
