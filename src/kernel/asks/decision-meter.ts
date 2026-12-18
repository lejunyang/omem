import type { App } from "../../core/app.ts";
import type { Config } from "../../core/config.ts";
import { one, run } from "../../core/db.ts";
import { newId, now } from "../../core/util.ts";
import { providerTokens } from "../agent/ai/ai-request.ts";
import { answeringNow, someoneWaits } from "../agent/run/runs.ts";
import { activeRunId } from "../runs/active-run.ts";
import { firedBySchedule } from "../runs/run-trigger.ts";
import { DECISION_SCENES, DECISION_SEND_ACTION, type DecisionScene } from "./decision-scenes.ts";
import type { SentDecisionRequest } from "./decision-transport.ts";

type Provider = Config["ai"]["providers"][number]["kind"];
type Source = "background" | "interactive" | "unknown" | "probe";
type Outcome = "sent" | "http-ok" | "http-redirect" | "http-error" | "transport-error" | "aborted" | "invalid-reply" | "refused";
export type DecisionMeterContext = { runRef?: string; scenes?: readonly DecisionScene[] };
type Frame = {
  call: string; provider: Provider; candidate: number; retry: number; ordinal: number; questions: number; scenes: DecisionScene[];
  source: Source; via: "run" | "schedule" | "unknown"; runId?: string;
  outcome: Outcome; http?: number; ms?: number; usage?: ReturnType<typeof providerTokens>;
};

function attribution(app: App, context: DecisionMeterContext | undefined, probe: boolean) {
  const active = activeRunId.getStore() || context?.runRef;
  const scheduled = firedBySchedule();
  const row = active && one<{ id: string; user_id: string | null; kind: string; input: string }>(app.db,
    "select id,user_id,kind,input from runs where id=?", active);
  const source: Source = probe ? "probe" : row ? (answeringNow(row.id) || someoneWaits(row) ? "interactive" : "background")
    : scheduled ? "background" : "unknown";
  return { source, via: row ? "run" as const : scheduled ? "schedule" as const : "unknown" as const,
    runId: row ? row.id : undefined, actor: row ? row.user_id ?? "system" : "system" };
}

export type DecisionWire = SentDecisionRequest & {
  usage(payload: unknown): void;
  rejected(kind: "invalid-reply" | "refused"): void;
};
export type DecisionCandidate = { sent(retry: number, signal: AbortSignal): DecisionWire | undefined; rejected(kind: "invalid-reply" | "refused"): void };

/** One ledger row per observed physical POST, inserted when its body is sent, then updated in place.
 * No payload/headers/URLs/model aliases/provider IDs/error text enter this ledger, even on failure. */
export function decisionMeter(app: App, questions: number, context?: DecisionMeterContext, probe = false) {
  const call = newId("ds");
  const scenes = [...new Set(context?.scenes?.filter(scene => Object.hasOwn(DECISION_SCENES, scene)) ?? [])];
  let attributionCache: ReturnType<typeof attribution> | undefined;
  // Logical work can be queued without sending. Capture only trusted synchronous scope before awaiting.
  try { attributionCache = attribution(app, context, probe); }
  catch { /* unavailable attribution must not block the decision */ }
  const identity = attributionCache ?? { source: probe ? "probe" as const : "unknown" as const, via: "unknown" as const, actor: "system" };
  const { actor, ...owner } = identity;
  let ordinal = 0;
  return (provider: Provider, candidate: number): DecisionCandidate => {
    let last: DecisionWire | undefined;
    return {
      sent(retry, signal) {
        const row: Frame = { call, provider, candidate, retry, ordinal: ++ordinal, questions, scenes, ...owner, outcome: "sent" };
        const start = performance.now();
        let id: number | bigint;
        try {
          id = run(app.db, "insert into audit_events(at,actor,action,target,detail) values(?,?,?,?,?)",
            now(), actor, DECISION_SEND_ACTION, "decision", JSON.stringify(row)).lastInsertRowid;
        } catch { return; }
        const store = () => {
          try { run(app.db, "update audit_events set detail=? where id=? and action=?", JSON.stringify(row), id, DECISION_SEND_ACTION); }
          catch { /* Metering may be unavailable; never retry the upstream request for it. */ }
        };
        const duration = () => Math.max(0, Math.round(performance.now() - start));
        const wire: DecisionWire = {
          headers(status) {
            if (row.outcome !== "sent" || !Number.isInteger(status) || status < 200 || status > 599) return;
            row.http = status; row.ms = duration(); row.outcome = status < 300 ? "http-ok" : status < 400 ? "http-redirect" : "http-error"; store();
          },
          failed() {
            if (row.outcome !== "sent" && row.outcome !== "http-ok") return;
            row.ms = duration(); row.outcome = signal.aborted ? "aborted" : "transport-error"; store();
          },
          usage(payload) {
            if (row.outcome !== "http-ok") return;
            const usage = providerTokens(payload);
            if (usage) { row.usage = usage; store(); }
          },
          rejected(kind) {
            if (row.outcome !== "http-ok") return;
            row.outcome = kind; store();
          },
        };
        last = wire;
        return wire;
      },
      rejected(kind) { last?.rejected(kind); },
    };
  };
}
