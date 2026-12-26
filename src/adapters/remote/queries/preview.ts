import { randomUUID } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { createRun, waitForRun, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { requireHostAccount } from "../../../kernel/identity/space-jobs.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { readEndpoint } from "./browser.ts";
import { samples, type QueryRequest, type Query, type Field } from "./contract.ts";

type Trial = {
  app: App; userId: string; request: QueryRequest; input: Record<string, string>;
  error?: HttpError; result?: { identity: Query["identity"]; fields: ReturnType<typeof samples> };
};
// Neither preview parameters nor raw response data go into a run, including after a retry or restart.
const trials = new Map<string, Trial>();
const proofs = new Map<string, Pick<Trial, "app" | "userId" | "request"> & { identity: Query["identity"]; fields: Field[]; until: number }>();

export async function runPreview({ app, run, signal }: RunContext) {
  const trial = trials.get(run.id);
  if (!trial || trial.app !== app) throw new Error("试查已经结束");
  const account = await requireHostAccount(app, trial.userId);
  try {
    const { identity, body } = await readEndpoint({ app, ...account, runId: run.id, actor: "user", role: "assistant", tools: null, spaces: null },
      trial.request, trial.input, () => {
        signal.throwIfAborted();
        if (!trials.has(run.id)) throw new HttpError(409, "试查已取消");
      });
    const fields = samples(body);
    if (!fields.length) throw new HttpError(409, "没有可选字段，请检查响应结构或换一个有结果的样例");
    trial.result = { identity, fields };
  } catch (e) {
    if (e instanceof HttpError) trial.error = e;
    throw new Error("试查未完成");
  }
}

export async function preview(app: App, userId: string, request: QueryRequest, input: Record<string, string>) {
  const account = await requireHostAccount(app, userId);
  const run = await createRun(app, { userId, spaceId: account.spaceId, kind: "queries-preview", title: "试查 · " + request.origin });
  const trial: Trial = { app, userId, request, input };
  trials.set(run.id, trial);
  try {
    const done = await waitForRun(app, run.id);
    if (done.status !== "done" || !trial.result) throw trial.error ?? new HttpError(409, "试查未完成，请重新试查");
    const { identity, fields } = trial.result;
    const token = randomUUID();
    const ttl = 600_000;
    proofs.set(token, { app, userId, request, identity, until: Date.now() + ttl, fields: fields.map(({ path, type }) => ({ path, type })) });
    setTimeout(() => proofs.delete(token), ttl).unref();
    return { token, profile: identity.name, label: identity.label, fields };
  } finally {
    trials.delete(run.id);
    await audit(app, userId, "queries.preview", request.origin, { runId: run.id, ok: !!trial.result });
  }
}

export function confirmed(app: App, userId: string, token: string, paths: string[]) {
  const proof = proofs.get(token);
  if (!proof || proof.until <= Date.now() || proof.app !== app || proof.userId !== userId)
    throw new HttpError(409, "试查已失效，请重新试查");
  const fields = proof.fields.filter(f => paths.includes(f.path));
  if (!fields.length || fields.length !== paths.length) throw new HttpError(400, "只能选择试查返回的字段");

  return { request: proof.request, identity: proof.identity, fields };
}

export function consume(tokens: string[]) {
  for (const token of tokens) proofs.delete(token);
}
