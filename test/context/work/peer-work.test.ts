import { expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { runPeerCommand } from "../../../src/kernel/peers/peer-exec.ts";
import { createApiToken, createUser, pairedTokens, revokePairedToken } from "../../../src/core/users.ts";
import { run } from "../../../src/core/db.ts";
import { reverseWorkBody, runIncomingWork } from "../../../src/context/work/peer-work.ts";
import { getRun } from "../../../src/kernel/agent/run/runs.ts";

it("配对令牌决定来源、作用域和接活策略，重发只建一条运行", async () => {
  const app = await testApp();
  const caller = { token: await createApiToken(app,"owner","peer:desk"), user: "owner" };
  const other = { token: await createApiToken(app,"owner","ordinary"), user: "owner" };
  const req = { key: "try-1", from: "desk", space: "personal", goal: "读说明", accept: "给出行号", deadline: new Date(Date.now()+60000).toISOString() };
  const send = (args: object) => runPeerCommand(app,"work-accept",args,caller);
  try {
    await expect(send(req)).rejects.toThrow("关闭接活");
    app.config.node.acceptWorkFrom = { [(await pairedTokens(app))[0].id]: "read" };
    await expect(send({ ...req, space: "missing" })).rejects.toThrow();
    await expect(send({ ...req, access: "write" })).rejects.toThrow("只接只读");
    await expect(runPeerCommand(app,"work-accept",req,other)).rejects.toThrow("配对令牌");
    const [first,second] = await Promise.all([send(req),send(req)]) as {runId: string}[];
    expect(second).toEqual(first);
    expect((await getRun(app,first.runId)).title).toContain("desk");
    await expect(runPeerCommand(app,"work-status",{key:req.key},{user:"owner",token:await createApiToken(app,"owner","peer:other")})).rejects.toThrow("没有这次派单");
    await runPeerCommand(app,"work-cancel",{key:req.key},caller);
    expect((await getRun(app,first.runId)).status).toBe("cancelled");
    const key = "cancel-before-send";
    const cancel = () => runPeerCommand(app, "work-cancel", { key }, caller);
    expect(await Promise.all([cancel(), cancel()])).toEqual([{ status: "cancelled" }, { status: "cancelled" }]);
    const late = await send({ ...req, key }) as { runId: string };
    expect((await getRun(app, late.runId)).status).toBe("cancelled");
  } finally { app.db.close(); }
});

it("旧派单换了账号后不能查、重发或取消，撤销配对后不再开跑", async () => {
  const app = await testApp();
  try {
    const caller = { token: await createApiToken(app, "owner", "peer:desk"), user: "owner" };
    const pair = (await pairedTokens(app))[0].id;
    app.config.node.acceptWorkFrom = { [pair]: "read" };
    await createUser(app, { id: "member", name: "小林" });
    const req = { key: "retry", from: "desk", space: "personal", goal: "读说明", accept: "给出行号", deadline: new Date(Date.now()+60000).toISOString() };
    const accept = () => runPeerCommand(app, "work-accept", req, caller);
    const { runId } = await accept() as { runId: string };
    const job = await getRun(app, runId);
    const invoke = () => runIncomingWork({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    await run(app.db, "update runs set user_id='member' where id=?", runId);
    await expect(accept()).rejects.toMatchObject({ status: 403 });
    for (const command of ["work-status", "work-cancel"]) {
      await expect(runPeerCommand(app, command, { key: req.key }, caller)).rejects.toMatchObject({ status: 403 });
    }
    await expect(invoke()).rejects.toMatchObject({ status: 403 });
    expect((await getRun(app, runId)).status).toBe("queued");
    await run(app.db, "update runs set user_id='owner' where id=?", runId);
    expect(await revokePairedToken(app, pair)).toBe(true);
    await expect(invoke()).rejects.toThrow("设备配对已变化");
  } finally { app.db.close(); }
});

it("反向派单的凭据只对签发的命令、参数和反向令牌有效",async () => {
  const app = await testApp();
  const paired = async (label:string) => ({user:"owner",token:await createApiToken(app,"owner","peer:" + label)});
  const direct = await paired("desk"), back = await paired("back"), other = await paired("independent");
  app.config.node.acceptWork = "read";
  try {
    const req = {key:"try-1",from:"desk",space:"personal",goal:"读说明",accept:"给出行号",deadline:new Date(Date.now()+60000).toISOString()};
    const accepted = await runPeerCommand(app,"work-accept",req,direct);
    const body = reverseWorkBody(JSON.stringify({command:"work-status",args:{key:req.key}}),direct.token,back.token);
    expect(body.includes(direct.token) || body.includes(back.token)).toBe(false);
    const {args} = JSON.parse(body);
    await expect(runPeerCommand(app,"work-status",args,back)).resolves.toMatchObject(accepted as object);
    await expect(runPeerCommand(app,"work-status",args,other)).rejects.toThrow("原配对不符");
    await expect(runPeerCommand(app,"work-cancel",args,back)).rejects.toThrow("原配对不符");
    await expect(runPeerCommand(app,"work-status",{...args,request:{key:"other"}},back)).rejects.toThrow("原配对不符");
  } finally { app.db.close(); }
});
