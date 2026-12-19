import { recallPurpose } from "../memory/recall-stats.ts";

/** Answering scenes only; a mention's triage run is followed by an agent with input.mention. */
export function isSearchAnswer(kind: string, input: Record<string, unknown> = {}) {
  if (recallPurpose(typeof input.spec === "string" ? input.spec : null) !== "answer") return false;
  if (kind === "ask" || kind === "front") return !input.wake && !input.coordinate && !input.handoff;
  // 「下一步」（lineNext）和关注里帮着看的（listenAssist）也是在替人查东西，和有人找你的处理一样算回答。
  return kind === "guest" || kind === "lark-command" || kind === "first-look" || (kind === "agent" && (!!input.mention || !!input.lineNext || !!input.listenAssist));
}
