import type { AskRenderer } from "./index.ts";
import { draftAskCard, restAskCard } from "../../messages/mention-reply.ts";

/** 有人找你: the draft's question drawn as the draft card always was, 还是继续拟 as its button always was (messages/mention-reply.ts). */
export const renderers = new Map<string, AskRenderer>([
  ["mention-reply", (app, ask) => draftAskCard(app, ask)],
  ["mention-reply-rest", (app, ask) => restAskCard(app, ask)],
]);
