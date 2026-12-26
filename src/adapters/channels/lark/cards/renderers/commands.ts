import { one } from "../../../../../core/db.ts";
import { buildCard, cardText, type CardBlock } from "../../messages/lark-send.ts";
import type { AskRenderer } from "./index.ts";

type QueryApproval = {
  name: string; requester: string; group: string; endpoint: string; input: Record<string, string>;
  fields: string[]; audience: string; rule: string;
};

const queryApproval: AskRenderer = async (app, ask) => {
  const row = await one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id);
  const { query, expiresAt } = JSON.parse(row?.context ?? "{}") as { query?: QueryApproval; expiresAt: string };
  const until = new Date(expiresAt);
  const pending = ask.status === "pending" && until.getTime() > Date.now();
  const blocks: CardBlock[] = query ? [
    { markdown: "**" + cardText(query.name) + "**" },
    { fields: [{ label: "发起人", value: cardText(query.requester) }, { label: "所在群", value: cardText(query.group) }] },
    { markdown: "**GET**　" + cardText(query.endpoint) },
    ...(Object.keys(query.input).length ? [{ markdown: "```\n" + Object.entries(query.input).map(([k, v]) => k + " = " + v).join("\n") + "\n```" }] : []),
    { markdown: "**" + cardText(query.audience) + "**\n返回字段　" + cardText(query.fields.join("、")) },
    { note: cardText(query.rule) },
  ] : [{ markdown: cardText(ask.question) }];
  if (pending) {
    blocks.push({ note: until.toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone }) + " 前有效，只放行这一次" },
      { buttons: [{ text: "允许这一次", value: "approve", style: "primary" }, { text: "拒绝", value: "reject", style: "danger" }] });
  } else {
    blocks.push({ note: ask.status !== "answered" ? "已过期，未发出查询" : ask.approved ? "已批准本次查询" : "已拒绝本次查询" });
  }
  return buildCard({ title: pending ? "要放行这次共享查询吗？" : "共享查询审批",
    color: pending ? "orange" : ask.approved ? "green" : "grey", blocks });
};

export const renderers = new Map<string, AskRenderer>([["queries-once", queryApproval]]);
