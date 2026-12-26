import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { recordModelSend } from "../ai/model-sends.ts";
import { startAgentSend } from "../ai/lane-admission.ts";
import { SessionHandover } from "../acp/compaction.ts";
import { isQuotaMessage, modelAnswered } from "../backends/capacity.ts";
import { isAgentRunError, type AgentEvent, type AgentResult } from "../types.ts";

/** One backend turn. Write in the caller's finally, outside its backend retry handling. */
export function agentSend(app: App, site: "agent" | "oneoff", task: string) {
  let sent: { provider: string; model: string; at: number } | undefined;
  /** The backend of this turn, until its model is heard from. */
  let unheard: AgentProfile | undefined;
  const heard = async () => {
    if (unheard) await modelAnswered(app, unheard);
    unheard = undefined;
  };
  let outcome: "ok" | "failed" | "refused" = "ok";
  const tokens = { input: 0, output: 0 };
  return {
    async event(e: AgentEvent) {
      // ACP and CLI already choose the backend's own counts or the relay's for each prompt.
      if (e.type === "tokens") {
        tokens.input += e.input;
        tokens.output += e.output;
      }
      // Its text may be the provider's own words about a limit; a thought or a tool call is the model's.
      if (e.type === "tool" || e.type === "thought") await heard();
    },
    async run(profile: AgentProfile, turn: () => Promise<AgentResult>) {
      sent = await startAgentSend(app, site, task, profile);
      unheard = profile;
      try {
        const result = await turn();
        await heard();
        sent.model = result.model ?? sent.model;
        return result;
      } catch (e) {
        if (e instanceof SessionHandover) throw e; // it wrote its handover: another AI goes on
        if (isAgentRunError(e)) {
          sent.model = e.model ?? sent.model;
          outcome = e.kind === "quota" || e.kind === "rate-limit" ? "refused" : "failed";
        } else {
          outcome = e instanceof Error && (isQuotaMessage(e.message) || /rate.?limit|too many requests|429/i.test(e.message)) ? "refused" : "failed";
        }
        throw e;
      }
    },
    async record() {
      if (sent) await recordModelSend(app, { site, task, ...sent }, outcome, tokens);
    },
  };
}
