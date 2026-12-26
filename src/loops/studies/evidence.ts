import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { artifactInbox, attachPath, attachText, deleteArtifacts } from "../../kernel/agent/run/artifacts.ts";
import type { TrialReport } from "./schema.ts";

/** Only the artifacts made by this submission can be removed on failure. Keep the inbox for a retry. */
export async function collectTrialEvidence(app: App, runId: string, report: TrialReport, by: string) {
  const evidence: string[] = [];
  const discard = () => deleteArtifacts(app, { ids: evidence.filter(ref => !ref.startsWith("src:")) });
  try {
    for (const ref of new Set(report.evidence)) {
      if (ref.startsWith("src:")) { evidence.push(ref); continue; }
      const taken = await attachPath(app, runId, ref, [artifactInbox(app, runId)], { source: "agent", by });
      evidence.push(...taken.made.map(a => a.id));
      if (!taken.made.length || taken.skipped.length) throw new HttpError(400, `证据没有收下：${taken.skipped.join("；") || ref}`);
    }
    if (report.evidence_text) evidence.push((await attachText(app, runId, report.evidence_text, { source: "agent", by, caption: "试验证据" })).id);
    return { evidence, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}
