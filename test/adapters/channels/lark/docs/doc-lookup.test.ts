import { expect, it, vi } from "vitest";
import { findLarkDoc } from "../../../../../src/adapters/channels/lark/docs/links.ts";
import { readProcess, SearchTimeout } from "../../../../../src/context/search/read-process.ts";
import { run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { sqlitePlan } from "../../../../db-backends.ts";
import { testApp } from "../../../../helpers.ts";

it("在独立进程按链接和文档标识查重，只有追踪归档时才比较移走的副本", async () => {
  const app = testApp();
  try {
    for (const id of ["team", "other"]) createSpace(app, { id, name: id });
    const doc = (id: string, space: string, uri: string, meta: object, updated: string) =>
      run(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,meta,captured_at,updated_at)
        values(?,?,'doc',?,?,'hash','',?,'0',?)`, id, space, uri, id, JSON.stringify(meta), updated);
    doc("original", "team", "https://tenant.larkoffice.com/wiki/K1?from=doc", { documentId: "D1" }, "1");
    doc("fragment", "team", "https://tenant.larkoffice.com/docs/D2#section", {}, "1");
    doc("prefix", "team", "https://tenant.larkoffice.com/wiki/K10", {}, "4");
    doc("moved", "other", "local/moved", { token: "K1" }, "2");
    doc("foreign", "other", "local/foreign", { token: "K1" }, "3");
    run(app.db, "insert into source_locations(origin_space,uri,source_id) values('team','old','moved')");
    const reader = readProcess(app, "documents");
    const request = vi.spyOn(reader, "request");
    const find = (path: string, moved = false) => findLarkDoc(app, "team", "https://example.com/" + path, moved);
    expect((await find("wiki/K1"))?.id).toBe("original");
    expect((await find("wiki/K1", true))?.id).toBe("moved");
    expect((await find("docx/D1"))?.id).toBe("original");
    expect((await find("docs/D2"))?.id).toBe("fragment");
    expect(await find("wiki/K")).toBeUndefined();
    run(app.db, "update sources set deleted_at='3' where id='moved'");
    expect((await find("wiki/K1", true))?.id).toBe("original");
    expect(reader.pids).toHaveLength(1);
    expect(readProcess(app).pids).toHaveLength(0);
    const [job] = request.mock.calls[1];
    if (job.op !== "sql") throw new Error("缺少文档查询");
    const plan = sqlitePlan(app.db, job.sql, ...job.params);
    if (plan) {
      expect(plan.join("\n")).toMatch(/SEARCH sources USING (?:COVERING )?INDEX sources_doc_lookup \(space_id=\?\)/);
      expect(plan.join("\n")).toMatch(/SEARCH source_locations .*\(origin_space=\?\)/);
    }
    request.mockRejectedValueOnce(new SearchTimeout());
    await expect(find("wiki/K1")).rejects.toThrow(SearchTimeout);
  } finally {
    vi.restoreAllMocks();
    app.db.close();
  }
});
