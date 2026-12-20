import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { one, run, setKv, tx } from "../../../../core/db.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError, json, localStamp, sha256 } from "../../../../core/util.ts";
import { q, who } from "../../../../kernel/http/request.ts";
import { audit, can, isOwner } from "../../../../kernel/identity/permissions.ts";
import { createChatAsBot } from "../identity/lark-invite.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { larkClientFor } from "../messages/lark-send.ts";
import { larkConfig } from "../module/config.ts";

const token = () => randomBytes(24).toString("hex");
const code = z.string().regex(/^[0-9a-f]{48}$/);
const hostKey = (id: string) => "lark.reception.host." + id;
const linkKey = (key: string) => "lark.reception.link." + sha256(key);
const read = (app: App, key: string) => one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value;
type Link = { key: string; appId: string; openId: string; template: string; count: number };
const defaultTemplate = "{姓名} · 咨询 {序号}";
const placeholders = /\{(姓名|日期|时间|序号)\}/g;

function fields(app: App, name: string, number: number): Record<string, string> {
  const [date, time] = localStamp(Date.now(), app.config.timezone).split(" ");
  return { 姓名: name, 日期: date, 时间: time, 序号: String(number).padStart(3, "0") };
}

function groupName(template: string, values: Record<string, string>) {
  if (/[{}\r\n]/.test(template.replace(placeholders, ""))) throw new HttpError(400, "请使用下方列出的群名变量");
  const name = template.replace(placeholders, (_, key) => values[key]).trim();
  if (!name || [...name].length > 60) throw new HttpError(400, "替换变量后的群名需要 1 到 60 个字");
  return name;
}

function ownLink(app: App, user: string) {
  return json<Link | null>(read(app, hostKey(user)) ?? "", null);
}

function hostOf(app: App, user: string) {
  const cfg = larkConfig(app);
  if (!cfg.enabled || !cfg.appId || !app.config.webUrl || !can(app, user, "lark.reception")) return null;
  const openId = isOwner(app, user) ? cfg.ownerOpenId : larkOpenIdOf(app, user);
  if (!openId) return null;
  return { user, openId, appId: cfg.appId, name: nameForOthers(app, user) };
}

/** A link stays bound to the same person, app and Feishu account even across a reconfiguration. */
function recipient(app: App, key: string) {
  const user = read(app, linkKey(key));
  const link = user && ownLink(app, user);
  const host = user && hostOf(app, user);
  if (!host || !link || link.key !== key || host.openId !== link.openId || host.appId !== link.appId)
    throw new HttpError(404, "建群链接已停用或无效，请联系对方获取新链接");
  return host;
}

function settings(app: App, user: string) {
  const link = ownLink(app, user);
  const host = hostOf(app, user);
  const active = link && host && link.appId === host.appId && link.openId === host.openId;
  return {
    url: active ? new URL("/lark/#/reception/" + link.key, app.config.webUrl).href : null,
    enabled: !!link, template: link?.template ?? defaultTemplate,
    fields: fields(app, nameForOthers(app, user), (link?.count ?? 0) + 1),
    problem: !host ? "请先设置网页地址、启用飞书机器人，并绑定自己的飞书身份" : link && !active ? "飞书身份已变更，请停用旧链接后重新生成" : null,
  };
}

function configure(app: App, user: string, { enabled, template }: { enabled: boolean; template?: string }) {
  return tx(app.db, () => {
    const current = ownLink(app, user);
    if (enabled) {
      const host = hostOf(app, user);
      if (!host) throw new HttpError(400, "还没有可用的飞书身份或网页地址");
      if (current && (current.openId !== host.openId || current.appId !== host.appId)) throw new HttpError(409, "请先停用旧链接");
      const key = current?.key ?? token();
      const count = current?.count ?? 0;
      const format = template ?? current?.template ?? defaultTemplate;
      groupName(format, fields(app, host.name, count + 1));
      setKv(app.db, hostKey(user), JSON.stringify({ key, appId: host.appId, openId: host.openId, template: format, count }));
      if (!current) setKv(app.db, linkKey(key), user);
    } else if (!enabled && current) {
      run(app.db, "delete from kv where key in (?, ?)", hostKey(user), linkKey(current.key));
    }
    audit(app, user, "lark.reception.link", user, { enabled });
    return settings(app, user);
  });
}

type Ticket = { key: string; expires: number; result?: Promise<{ url: string }>; name?: string; chatId?: string; attempts: number };
const minute = 60_000;

function reserveName(app: App, user: string, key: string) {
  return tx(app.db, () => {
    const link = ownLink(app, user);
    if (!link || link.key !== key) throw new HttpError(404, "建群链接已停用");
    const name = groupName(link.template, fields(app, nameForOthers(app, user), ++link.count));
    setKv(app.db, hostKey(user), JSON.stringify(link));
    return name;
  }, { mode: "immediate" });
}

async function openGroup(app: App, ticket: Ticket, nonce: string) {
  const { key } = ticket;
  const host = recipient(app, key);
  const client = larkClientFor("main");
  const uuid = sha256("reception:" + key + ":" + nonce).slice(0, 36);
  if (!ticket.chatId) {
    ticket.name ??= reserveName(app, host.user, key);
    try {
      const made = await createChatAsBot(app, {
        name: ticket.name, description: "通过飞书签名发起的会话",
        owner: { openId: host.openId, name: host.name }, people: [], bots: [],
      }, { bot: "main", uuid, requestedBy: host.user });
      ticket.chatId = made.chatId;
    } catch {
      throw new HttpError(502, "机器人暂时无法建群，请稍后重试或直接联系对方");
    }
  }
  const chatId = ticket.chatId;
  recipient(app, key);
  try {
    const group = await client.im.chat.get({ path: { chat_id: chatId }, params: { user_id_type: "open_id" } });
    if (group?.code !== 0 || group.data?.owner_id !== host.openId || group.data.external !== false)
      throw new Error("无法核实群主和内部群状态");
    const res = await client.im.chat.link({ path: { chat_id: chatId }, data: { validity_period: "week" } });
    const url = new URL(res?.data?.share_link);
    if (res?.code !== 0 || url.protocol !== "https:" || url.username || url.password || !/(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/.test(url.hostname))
      throw new Error("无效的飞书入群链接");
    recipient(app, key);
    audit(app, host.user, "lark.reception.created", chatId, { appId: host.appId });
    return { url: url.href };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    audit(app, host.user, "lark.reception.share-failed", chatId);
    throw new HttpError(502, "群已创建，暂时无法获取入群链接。请在本页重试");
  }
}

export function registerReception(server: FastifyInstance, app: App) {
  server.get("/api/lark/reception", async (req, reply) => {
    reply.header("cache-control", "no-store");
    return settings(app, who(req));
  });
  server.put("/api/lark/reception", async req =>
    configure(app, who(req), q(z.object({ enabled: z.boolean(), template: z.string().trim().min(1).max(120).optional() }).strict(), req.body)));

  // No session or user credentials on these two routes. Only the host can pick the recipient.
  const tickets = new Map<string, Ticket>();
  const hits = new Map<string, number[]>();
  server.post("/api/lark/reception/preview", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { key, resume } = q(z.object({ key: code, resume: code.optional() }).strict(), req.body);
    const host = recipient(app, key);
    const now = Date.now();
    for (const [id, t] of tickets) if (t.expires <= now) tickets.delete(id);
    const previous = resume && tickets.get(resume);
    if (previous && previous.key === key) {
      const ready = await previous.result?.catch(() => undefined);
      recipient(app, key);
      return { host: host.name, nonce: resume, url: ready?.url };
    }
    if (tickets.size >= 2000) throw new HttpError(429, "请求太多，请稍后重试");
    const nonce = token();
    tickets.set(nonce, { key, attempts: 0, expires: now + 10 * minute });
    return { host: host.name, nonce };
  });
  server.post("/api/lark/reception/create", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const { key, nonce } = q(z.object({ key: code, nonce: code }).strict(), req.body);
    const host = recipient(app, key);
    const ticket = tickets.get(nonce);
    const now = Date.now();
    if (!ticket || ticket.key !== key || ticket.expires <= now) throw new HttpError(410, "页面已过期，请重新打开签名链接");
    if (ticket.result) return ticket.result;
    if (ticket.attempts >= 3) throw new HttpError(429, "已多次尝试，请直接联系对方");
    if (!ticket.attempts) {
      for (const [id, times] of hits) {
        const recent = times.filter(at => now - at < (id.startsWith("ip:") ? 10 : 60) * minute);
        if (recent.length) hits.set(id, recent);
        else hits.delete(id);
      }
      const ip = "ip:" + req.ip, account = "host:" + host.user;
      if ((hits.get(ip)?.length ?? 0) >= 5 || (hits.get(account)?.length ?? 0) >= 20)
        throw new HttpError(429, "建群太频繁，请稍后重试或直接联系对方");
      for (const id of [ip, account]) hits.set(id, [...(hits.get(id) ?? []), now]);
    }
    // Coalesce double clicks. Feishu deduplicates the same uuid on a retry after a transport failure.
    ticket.attempts++;
    ticket.result = openGroup(app, ticket, nonce).catch(e => {
      ticket.result = undefined;
      throw e;
    });
    return ticket.result;
  });
}
