import { afterEach, describe, expect, it } from "vitest";
import { countRuns, createRun, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { all, run } from "../../../src/core/db.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { captureRecentDocs } from "../../../src/adapters/channels/lark/lark-personal.ts";
import { testApp } from "../../helpers.ts";

afterEach(() => setLarkCliForTests(null));

describe("run list filters", () => {
  it("takes several kinds and one agent spec's runs at once", async () => {
    const app = await testApp();
    await createRun(app, { userId: "owner", kind: "heartbeat", title: "巡检" });
    await createRun(app, { userId: "owner", kind: "ingest", title: "整理" });
    await createRun(app, { userId: "owner", kind: "agent", title: "分析报警", input: { spec: "alert-analyst" } });
    await createRun(app, { userId: "owner", kind: "agent", title: "写周报", input: { spec: "writer" } });
    const titles = async (kind: string) => (await listRuns(app, { kind })).map((r) => r.title).sort();
    expect(await titles("heartbeat,ingest")).toEqual(["巡检", "整理"]);
    expect(await titles("agent:alert-analyst")).toEqual(["分析报警"]);
    expect(await titles("agent:alert-analyst,heartbeat")).toEqual(["分析报警", "巡检"]);
    expect(await titles("agent")).toEqual(["写周报", "分析报警"]);
    expect(await countRuns(app, { kind: "agent:writer,ingest" })).toBe(2);
    app.db.close();
  });

});

describe("docs the owner opened lately", () => {
  it("reads each one once", async () => {
    const app = await testApp();
    const ORIGIN = "https://tenant.larkoffice.com";
    const searches: string[][] = [];
    setLarkCliForTests(async (args) => {
      if (args[0] === "drive" && args[1] === "+search") {
        searches.push(args);
        return { ok: true, data: { has_more: false, results: [
          { title_highlighted: "<h>差旅</h>报销制度", result_meta: { url: `${ORIGIN}/docx/Travel`, doc_types: "DOCX" } },
          { title_highlighted: "项目 A 方案", result_meta: { url: `${ORIGIN}/wiki/PlanA`, doc_types: "WIKI" } },
        ] } };
      }
      if (args[0] === "docs" && args[1] === "+fetch") {
        const token = args[args.indexOf("--doc") + 1].split("/").pop()!;
        const title = token === "Travel" ? "差旅报销制度" : "项目 A 方案";
        return { ok: true, data: { document: { document_id: `doc_${token}`, revision_id: 1, content: `<title>${title}</title>\n正文 ${token}` } } };
      }
      if (args[0] === "wiki") return { ok: true, data: { node: { obj_type: "docx", obj_token: "PlanA", title: "项目 A 方案" } } };
      throw new Error(`unexpected ${args.join(" ")}`);
    });
    const touched = new Map<string, Set<string>>();
    expect(await captureRecentDocs(app, touched)).toBe(2);
    expect(searches[0]).toEqual(expect.arrayContaining(["--opened-since", "7d", "--sort", "open_time"]));
    expect((await all<{ title: string }>(app.db, "select title from sources where kind != 'chat' order by title")).map((s) => s.title)).toEqual(expect.arrayContaining(["差旅报销制度"]));
    expect(touched.get("personal")?.size).toBeGreaterThan(0);
    // Opened again later: not read again (the docs check keeps saved docs current).
    expect(await captureRecentDocs(app, new Map())).toBe(0);
    await run(app.db, "delete from kv where key like 'lark_recent_doc:%'");
    app.db.close();
  });
});
