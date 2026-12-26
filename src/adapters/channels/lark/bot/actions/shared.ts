import type { App } from "../../../../../core/app.ts";
import type { Interaction } from "../../messages/lark-send.ts";
import { larkCardMarkdown } from "../../cards/lark-markdown.ts";

export type CardActionResult = { toast: { type: string; content: string }; card?: unknown };
export type CardActionContext = {
  app: App;
  inter: Interaction;
  askHandler?: string | null;
  operator: string;
  operatorUser: () => string | null | Promise<string | null>;
  messageId: string;
  action: any;
  value: any;
  named: RegExpExecArray | null;
  notificationId: unknown;
  opName: string;
  nameOf: (openId: string) => Promise<string>;
};
export type CardActionHandler = (context: CardActionContext) => Promise<CardActionResult>;
export type CardActionHandlers = Partial<Record<Interaction["purpose"], CardActionHandler>>;

/** A name lookup may call the contacts API: inside the callback it gets a short budget, then the id stands in. */
const NAME_WAIT_MS = 300;
export function quickName(nameOf: (openId: string) => Promise<string>, openId: string, waitMs = NAME_WAIT_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([nameOf(openId).catch(() => openId), new Promise<string>((ok) => { timer = setTimeout(() => ok(openId), waitMs); })]).finally(() => clearTimeout(timer));
}

/** The card in a card.action.trigger response must be { type: "raw", data: <card json> }. */
export function rawCard(card: Record<string, unknown>) {
  return { type: "raw", data: larkCardMarkdown(card) };
}

export function safeJson(s: string) {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

// Both questions and standalone notifications use the same lazy business import.
export const loadLongTaskCard = () => import("../../../../../loops/supervise/long-task-card.ts");
