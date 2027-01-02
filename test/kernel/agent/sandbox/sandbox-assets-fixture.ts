import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { answerAccess } from "../../../../src/kernel/agent/sandbox/asset-access.ts";
import type { AssetFolder, SandboxAssets } from "../../../../src/kernel/agent/sandbox/sandbox-assets.ts";

export async function sandboxAssetsFixture(app: App) {
  await createUser(app, { id: "reader", name: "小林" });
  for (const id of ["team", "other"]) await createSpace(app, { id, name: id });
  await addMember(app, "team", "reader", "reader");
  async function source(id: string, space = "team", visibility = "space", origin = "sources") {
    await run(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,visibility)
      values(?,?,'doc',?,'示例','hash','','0','0',?)`, id, space, id, visibility);
    await run(app.db, "insert into stored_file_refs(origin,ref,name,target) values(?,?,?,?)", origin, id, id + ".png", id);
  }
  async function artifact(id: string, user: string, scope: string[] | null, space = "team") {
    await run(app.db, "insert into runs(id,kind,user_id,space_id,scope,created_at) values(?,'ask',?,?,?,'0')",
      id, user, space, scope && JSON.stringify(scope));
    await run(app.db, `insert into run_artifacts(id,key,run_id,space_id,name,kind,entry,source,created_at)
      values(?,'test',?,?,'sample.txt','text','sample.txt','check','0')`, id, id, space);
  }
  /** What `ls` of the folder gets, and what opening each of `names` gets. */
  const list = async (list: AssetFolder, user = "reader") => await answerAccess(app, { user, list }) as SandboxAssets;
  const opens = async (kind: "file" | "artifact", names: string[], user = "reader") => {
    const open: string[] = [], links: Record<string, string> = {};
    for (const name of names) {
      const answer = await answerAccess(app, kind === "file" ? { user, file: name } : { user, artifact: name });
      if ("allowed" in answer && answer.allowed) open.push(name);
      Object.assign(links, "links" in answer ? answer.links : {});
    }
    return { open, links };
  };
  return { app, source, artifact, list, opens };
}
