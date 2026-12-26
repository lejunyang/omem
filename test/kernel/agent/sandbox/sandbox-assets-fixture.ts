import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { sandboxData } from "../../../../src/kernel/agent/sandbox/sandbox-data.ts";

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
  const view = async (user = "reader") => {
    const plan = await sandboxData(app, user);
    if (!("load" in plan)) throw new Error("应通过只读进程准备沙箱");
    return plan.load();
  };
  return { app, source, artifact, view };
}
