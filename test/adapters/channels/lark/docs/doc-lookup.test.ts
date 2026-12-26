import { expect, it, vi } from "vitest";
import { findLarkDoc } from "../../../../../src/adapters/channels/lark/docs/links.ts";
import { readProcess, SearchTimeout } from "../../../../../src/context/search/read-process.ts";
import { run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { testApp } from "../../../../helpers.ts";

it("在独立进程按链接和文档标识查重，只有追踪归档时才比较移走的副本", async () => {
  const app = await testApp();
  try {
    for (const id of ["team", "other"]) await createSpace(app, { id, name: id });
    const doc = (id: string, space: string, uri: string, meta: object, updated: string) =>
      run(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,meta,captured_at,updated_at)
        values(?,?,'doc',?,?,'hash','',?,'0',?)`, id, space, uri, id, JSON.stringify(meta), updated);
    await doc("original", "team", "https://tenant.larkoffice.com/wiki/K1?from=doc", { documentId: "D1" }, "1");
    await doc("fragment", "team", "https://tenant.larkoffice.com/docs/D2#section", {}, "1");
    await doc("prefix", "team", "https://tenant.larkoffice.com/wiki/K10", {}, "4");
    await doc("moved", "other", "local/moved", { token: "K1" }, "2");
    await doc("foreign", "other", "local/foreign", { token: "K1" }, "3");
    await run(app.db, "insert into source_locations(origin_space,uri,source_id) values('team','old','moved')");
    const reader = readProcess(app, "documents");
    const request = vi.spyOn(reader, "request");
    const find = (path: string, moved = false) => findLarkDoc(app, "team", "https://example.com/" + path, moved);
    expect((await find("wiki/K1"))?.id).toBe("original");
    expect((await find("wiki/K1", true))?.id).toBe("moved");
    expect((await find("docx/D1"))?.id).toBe("original");
    expect((await find("docs/D2"))?.id).toBe("fragment");
    expect(await find("wiki/K")).toBeUndefined();
    await run(app.db, "update sources set deleted_at='3' where id='moved'");
    expect((await find("wiki/K1", true))?.id).toBe("original");
    expect(reader.pids).toHaveLength(1);
    expect(readProcess(app).pids).toHaveLength(0);
    request.mockRejectedValueOnce(new SearchTimeout());
    await expect(find("wiki/K1")).rejects.toThrow(SearchTimeout);
  } finally {
    vi.restoreAllMocks();
    app.db.close();
  }
});
