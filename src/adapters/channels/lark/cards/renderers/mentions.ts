import type { AskRenderer } from "./index.ts";
import { draftAskCard } from "../../messages/mention-reply.ts";

/** 有人找你: the draft's question drawn as the draft card always was (messages/mention-reply.ts). */
export const renderers = new Map<string, AskRenderer>([["mention-reply", (app, ask) => draftAskCard(app, ask)]]);
