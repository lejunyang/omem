import { expect, it } from "vitest";
import { featuresOf, grantedFeatures, larkCommandFeatures, scopesFor } from "../../../../../src/kernel/identity/features.ts";

it("读评论随“文档与知识库”申请，写评论随“让助手写文档”申请；之前的授权仍算已授权", () => {
  const docs = scopesFor("lark", ["docs"]);
  const write = scopesFor("lark", ["doc-write"]);
  expect(docs).toContain("docs:document.comment:read");
  expect(write).toEqual(expect.arrayContaining(["docs:document.comment:create", "docs:document.comment:update"]));
  expect(docs).not.toContain("docs:document.comment:create");

  // A connection granted before the comment scopes joined: both features still count as granted.
  const without = (scopes: string[]) => scopes.filter((s) => !s.startsWith("docs:document.comment:"));
  const earlier = [...without(docs), ...without(write)];
  expect(grantedFeatures("lark", earlier)).toEqual(expect.arrayContaining(["docs", "doc-write"]));
  for (const f of featuresOf("lark").filter((f) => f.id === "docs" || f.id === "doc-write"))
    expect(f.requiredScopes?.some((s) => s.startsWith("docs:document.comment:"))).toBe(false);

  // Someone not connected yet is asked for the feature the comment command needs.
  expect(larkCommandFeatures(["drive", "+list-comments", "--doc", "https://tenant.larkoffice.com/docx/x"])).toEqual(["docs"]);
  expect(larkCommandFeatures(["drive", "file.comments", "list"])).toEqual(["docs"]);
  expect(larkCommandFeatures(["drive", "file.comments", "batch_query"])).toEqual(["docs"]);
  expect(larkCommandFeatures(["drive", "+add-comment", "--doc", "https://tenant.larkoffice.com/docx/x"])).toEqual(["doc-write"]);
  expect(larkCommandFeatures(["drive", "file.comments", "patch"])).toEqual(["doc-write"]);
  expect(larkCommandFeatures(["drive", "file.comment.replys", "create"])).toEqual(["doc-write"]);
  expect(larkCommandFeatures(["docs", "+fetch", "--doc", "x"])).toEqual(["docs"]);
});
