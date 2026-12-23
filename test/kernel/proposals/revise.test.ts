import { afterEach, beforeEach, expect, it } from "vitest";
import { answerAsk } from "../../../src/kernel/asks/asks.ts";
import { HttpError } from "../../../src/core/util.ts";
import { one } from "../../../src/core/db.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { readProposal } from "../../../src/kernel/proposals/repository.ts";
import { decideProposal, submitProposal } from "../../../src/kernel/proposals/service.ts";
import { testApp } from "../../helpers.ts";
import { fixtureKind, promotionInput, proposalUsers } from "./fixtures.ts";

const plain = fixtureKind("revise.no"), kind = fixtureKind("revise.yes");
kind.revise = (_app, p, change) => {
  const { text } = change as { text: string };
  if (!text) throw new HttpError(400, "正文不能空");
  return { title: text, change: { ...p.change as object, text } };
};
let app: ReturnType<typeof testApp>;
beforeEach(() => { app = testApp(); proposalUsers(app); });
afterEach(async () => { app.db.close(); await new Promise<void>(r => setImmediate(r)); });
const human = (userId: string) => ({ userId, runId: null });
const propose = (id: string) => submitProposal(app, human("author"), { kind: id, input: promotionInput("原来的") });
const saved = (id: string) => one<{ value: string }>(app.db, "select value from kv where key=?", `test-proposal:${id}`)?.value;

it("决定的人改过再采纳：写进去的和留在记录里的都是改过的那份", async () => {
  const p = await propose(kind.id), ask = openProposalAsk(app, p.ref)!;
  const done = await decideProposal(app, human("manager"), p.ref, { action: "adopt", version: p.version, askId: ask.id, change: { text: "改过的" } });
  expect(done).toMatchObject({ state: "applied", title: "改过的", change: { text: "改过的" }, decided: { by: "manager" } });
  expect(saved(p.ref.id)).toBe("改过的");
});

it("没过种类的检查、没有决定权、种类不支持：记录和提问都原样留着", async () => {
  const p = await propose(kind.id), ask = openProposalAsk(app, p.ref)!;
  const adopt = (user: string, change: unknown) => decideProposal(app, human(user), p.ref, { action: "adopt", version: p.version, change });
  await expect(adopt("manager", { text: "" })).rejects.toMatchObject({ status: 400 });
  // 提议人看得到这条提议，但不能决定，也就不能改它。
  await expect(adopt("author", { text: "改过的" })).rejects.toMatchObject({ status: 403 });
  expect(readProposal(app.db, p.ref)).toEqual(p);
  await answerAsk(app, ask.id, { choice: 0, by: "manager" });
  expect(saved(p.ref.id)).toBe("原来的");

  const other = await propose(plain.id);
  await expect(decideProposal(app, human("manager"), other.ref, { action: "adopt", version: other.version, change: { text: "改过的" } })).rejects.toMatchObject({ status: 400 });
  expect(readProposal(app.db, other.ref)).toEqual(other);
});

it("目标不收时不留下改动；拿着旧版本的人不会采纳到没看过的内容", async () => {
  const p = await propose(kind.id), validate = kind.validate;
  kind.validate = async () => { throw new HttpError(409, "目标已经有了"); };
  try { await expect(decideProposal(app, human("manager"), p.ref, { action: "adopt", version: p.version, change: { text: "改过的" } })).rejects.toThrow("目标已经有了"); }
  finally { kind.validate = validate; }
  expect(readProposal(app.db, p.ref)).toEqual(p);

  const [edited, stale] = await Promise.allSettled([
    decideProposal(app, human("manager"), p.ref, { action: "adopt", version: p.version, change: { text: "改过的" } }),
    decideProposal(app, human("manager"), p.ref, { action: "adopt", version: p.version }),
  ]);
  const applied = readProposal(app.db, p.ref)!;
  expect([edited.status, stale.status].sort()).toEqual(["fulfilled", "rejected"]);
  expect(applied.title).toBe(edited.status === "fulfilled" ? "改过的" : "原来的");
  expect(saved(p.ref.id)).toBe(applied.title);
});
