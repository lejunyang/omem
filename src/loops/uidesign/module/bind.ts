// The implementations behind the design module's synchronous hooks (hooks.ts, bound.ts). Loaded with the
// module's tools (tools/index.ts, through src/app/module-code.ts): wherever a data directory is opened.
import { one } from "../../../core/db.ts";
import { previewMockSettingsSchema } from "../../../core/spaces.ts";
import { HttpError, sameJson } from "../../../core/util.ts";
import { checkFixPaths, checkPlayground, checkRepoProto } from "../protos/repo-proto.ts";
import { hasSpaceSpec } from "../spec.ts";
import { checkSpecScopes } from "../spec-scope.ts";
import { bound } from "./bound.ts";

/** A space's `uidesign` settings, each part checked when it changes and stored cleaned. */
function normalizeSpaceSettings(next: unknown, prev: unknown): unknown {
  const part = (v: unknown, key: string) => (v as Record<string, unknown> | undefined)?.[key];
  let out = next;
  const check = (key: string, clean: (v: unknown) => unknown, wrong: string, empty: unknown[] = [undefined, null]) => {
    const v = part(next, key);
    if (empty.includes(v) || sameJson(v, part(prev, key))) return;
    try {
      out = { ...(out as object), [key]: clean(v) };
    } catch (e) {
      throw new HttpError(400, `${wrong}：${(e as Error).message}`);
    }
  };
  // A repository's prototype conventions (repo-proto.ts).
  check("repoProto", checkRepoProto, "原型约定有误");
  // The prototype workspace for standalone pages (playground.ts).
  check("playground", checkPlayground, "原型工作区设置有误", [undefined, null, ""]);
  // Where a style-only delegation may change files (fix.ts).
  check("fixPaths", checkFixPaths, "只改样式的路径有误");
  // Other specs for some folders or pages (spec.ts); a spec not in the library yet is let through.
  check("specs", checkSpecScopes, "按目录或页面用的设计规范有误");
  // Mock data for a prototype's preview (preview-mock.ts).
  const mock = part(next, "previewMock");
  if (mock != null && !sameJson(mock, part(prev, "previewMock"))) {
    const parsed = previewMockSettingsSchema.safeParse(mock);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(400, `预览 Mock 设置有误：uidesign.previewMock${issue.path.length ? "." + issue.path.join(".") : ""}：${issue.message}`);
    }
    out = { ...(out as object), previewMock: parsed.data };
  }
  return out;
}

bound.spaceSettings = normalizeSpaceSettings;
bound.hasSpaceSpec = hasSpaceSpec;
// A prototype being made or looked at keeps its workspace and dev server (protos.ts `holder_run_id`).
bound.holdsWorkspace = async (app, runId) => !!await one(app.db, "select 1 from uidesign_protos where holder_run_id=? and status in ('drafting','review')", runId);
