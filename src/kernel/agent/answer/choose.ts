// 这次回答用哪份消息模板、写给谁看，为什么。docs/v2/kernel/answer-style.md 第 2 节；选择只写在这里。
import { seqFilter, seqFlatMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { getUser, resolveIdentity, updateUser } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { openIdsOf } from "../../identity/chat-readers.ts";
import { isOwner } from "../../identity/permissions.ts";
import { extensions } from "../../modules/extension-points.ts";
import { chatSettings, setChatSettings } from "../session/threads.ts";
import { DEFAULT_AUDIENCE, DEFAULT_TEMPLATE, findAnswer, listAnswers, OWNER_AUDIENCE, readAnswer, requireAudience, type Audience, type Template } from "./files.ts";

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 群里最近谁在说话、一个人在共享画像里的角色；材料提供（src/context/sources/run-context.ts）。 */
    chatPeople: {
      speakers(app: App, chatId: string): string[] | Promise<string[]>;
      roles(app: App, openId: string, reader: AnswerReader): string[] | Promise<string[]>;
    };
  }
}
declare module "../../../core/users.ts" {
  interface UserSettings {
    /** 账号页“助手怎么回我”：按哪一种写，和自己补的要求。 */
    answers?: { audience?: string; extra?: string } | null;
  }
}

/** 取画像时按谁的可见范围；访客的一轮不读个人空间。 */
export type AnswerReader = { userId: string; guest?: boolean };
/** 一个人：omem 用户，或只有飞书 ID 的同事。 */
export type Person = { userId?: string; openId?: string };
export type AnswerFacts = {
  /** 哪里选了模板，靠前的先算：`id` 是消息模板，`doc` 是文档模板。 */
  picks: { by: string; id: string | undefined; doc: string | undefined }[];
  /** 提问的人；没有人提问就不给。 */
  asker?: Person;
  /** 消息发到哪些群。 */
  chats: string[];
  reader: AnswerReader;
};
export type AnswerStyle = {
  template: Template;
  /** 写文档时按哪一份；哪里都没选就没有。 */
  document?: Template;
  /** 第一个是开头按哪种写，其余的各折叠一段。 */
  audiences: Audience[];
  /** 提问的人自己补的要求。 */
  extra?: string;
  /** 给运行页看的一句话：选了哪两份、为什么。 */
  why: string;
};
type Reason = { audience: Audience; why: string };

/** 角色里最先出现的词算数，同一处取长的：“测试开发”算测试，“产品研发负责人”算产品。 */
function audienceOfRole(role: string, list: Audience[]): Audience | undefined {
  const text = role.toLowerCase();
  return list.flatMap(audience => audience.roles.map(word => ({ audience, at: text.indexOf(word.toLowerCase()), size: word.length })))
    .filter(hit => hit.at >= 0).sort((a, b) => a.at - b.at || b.size - a.size)[0]?.audience;
}

/** 这个人自己选的，或画像里的角色对上的；都没有就是 undefined。 */
async function knownAudience(app: App, person: Person, reader: AnswerReader, list: Audience[]) {
  const userId = person.userId ?? await resolveIdentity(app, "lark", person.openId) ?? undefined;
  const own = userId ? (await getUser(app, userId)).settings.answers : undefined;
  const picked = list.find(a => a.id === own?.audience);
  const byRole = async () => {
    const ids = userId ? await openIdsOf(app, userId, (await getUser(app, userId)).email) : person.openId ? [person.openId] : [];
    for (const id of ids) for (const role of await seqFlatMap(extensions("chatPeople"), async people => await people.roles(app, id, reader))) {
      const audience = audienceOfRole(role, list);
      if (audience) return audience;
    }
  };
  return { userId, extra: own?.extra, picked, byRole };
}

/** 群设置里选的几种；没选就是空。按飞书群记，几个机器人共用一份。 */
const chatPicks = (app: App, chatId: string, list: Audience[]) => seqFilter(list, async a => (await chatSettings(app, "lark", chatId)).audiences?.includes(a.id));

async function forAsker(app: App, facts: AnswerFacts, person: Person, list: Audience[]): Promise<Reason & { extra?: string }> {
  const { userId, extra, picked, byRole } = await knownAudience(app, person, facts.reader, list);
  if (picked) return { audience: picked, why: "对方在账号页选的", extra };
  const group = [...new Set(await seqFlatMap(facts.chats, chat => chatPicks(app, chat, list)))];
  if (group.length === 1) return { audience: group[0], why: "群设置里选的", extra };
  const role = await byRole();
  if (role) return { audience: role, why: "共享画像里的角色", extra };
  if (userId && await isOwner(app, userId)) return { audience: readAnswer(app, "audiences", OWNER_AUDIENCE), why: "主人默认", extra };
  return { ...byDefault(app), extra };
}

function byDefault(app: App): Reason {
  const id = app.config.answers.defaultAudience;
  const found = findAnswer(app, "audiences", id);
  return found ? { audience: found, why: "默认" } : { audience: readAnswer(app, "audiences", DEFAULT_AUDIENCE), why: `设置里的默认 ${id} 已经不在了` };
}

/** 群里有哪几种人：群设置选了就用它，没选按最近说话的人；认不出的人不算数。越不懂技术的越靠前。 */
export async function chatAudiences(app: App, chats: string[], reader: AnswerReader): Promise<{ audiences: Audience[]; why: string }> {
  const list = listAnswers(app, "audiences");
  let guessed = false;
  const found = new Set(await seqFlatMap(chats, async chat => {
    const picked = await chatPicks(app, chat, list);
    if (picked.length) return picked;
    const people = await seqFlatMap(await seqFlatMap(extensions("chatPeople"), async p => await p.speakers(app, chat)), async openId => {
      const { picked: own, byRole } = await knownAudience(app, { openId }, reader, list);
      return own ?? await byRole() ?? [];
    });
    guessed ||= !!people.length;
    return people;
  }));
  if (!found.size) { const { audience, why } = byDefault(app); return { audiences: [audience], why }; }
  return { audiences: [...found].sort((a, b) => a.plain - b.plain), why: guessed ? "群里说话的人的画像" : "群设置里选的" };
}

export async function chooseAnswer(app: App, facts: AnswerFacts): Promise<AnswerStyle> {
  const gone: string[] = [];
  /** 靠前的地方先算；选的那一份已经删掉了就往下一级退。 */
  const picked = (key: "id" | "doc", label: string) => {
    for (const pick of facts.picks) {
      const id = pick[key];
      if (!id) continue;
      const found = findAnswer(app, "templates", id);
      if (found) return { found, by: `${pick.by}选的` };
      gone.push(`${pick.by}选的${label} ${id} 已经不在了`);
    }
  };
  const message = picked("id", "消息模板"), doc = picked("doc", "文档模板");
  const template = message?.found ?? readAnswer(app, "templates", DEFAULT_TEMPLATE), by = message?.by ?? "默认";
  const asked = facts.asker ?? (facts.chats.length ? undefined : { userId: facts.reader.userId });
  const one = asked && await forAsker(app, facts, asked, listAnswers(app, "audiences"));
  const { audiences, why } = one ? { audiences: [one.audience], why: one.why } : await chatAudiences(app, facts.chats, facts.reader);
  const [first, ...rest] = audiences.map(a => a.name);
  return {
    template, ...(doc ? { document: doc.found } : {}), audiences, ...(one?.extra ? { extra: one.extra } : {}),
    why: [`回答方式：按“${template.name}”写（${by}），给${first}看（${why}）${rest.length ? `，另给${rest.join("、")}折叠` : ""}`, ...(doc ? [`写文档按“${doc.found.name}”（${doc.by}）`] : []), ...gone].join("；"),
  };
}

// ---- 自己的选择 -------------------------------------------------------------

/** 账号页那一项：选了什么，没选时现在按哪一种、为什么。 */
export async function answerPreference(app: App, userId: string) {
  const { audience = null, extra = "" } = (await getUser(app, userId)).settings.answers ?? {};
  const now = await forAsker(app, { picks: [], chats: [], reader: { userId } }, { userId }, listAnswers(app, "audiences"));
  return { audience, extra, effective: { id: now.audience.id, name: now.audience.name, why: now.why } };
}

export async function saveAnswerPreference(app: App, userId: string, input: { audience?: string | null; extra?: string }) {
  requireAudience(app, input.audience);
  const own = { ...(await getUser(app, userId)).settings.answers, ...input };
  await updateUser(app, userId, { settings: { answers: own.audience || own.extra ? { ...(own.audience ? { audience: own.audience } : {}), ...(own.extra ? { extra: own.extra } : {}) } : null } });
  return answerPreference(app, userId);
}

// ---- 群的选择 ---------------------------------------------------------------

/** 群页面那一项：选了哪几种，没选时推出来的是哪几种、凭什么。 */
export async function chatAnswers(app: App, chatId: string, userId: string) {
  const { audiences, why } = await chatAudiences(app, [chatId], { userId });
  return { audiences: (await chatSettings(app, "lark", chatId)).audiences ?? [], effective: { audiences: audiences.map(({ id, name }) => ({ id, name })), why } };
}

export async function saveChatAnswers(app: App, chatId: string, userId: string, audiences: string[]) {
  for (const id of audiences) requireAudience(app, id);
  if (!/^oc_[\w-]+$/.test(chatId)) throw new HttpError(400, "只能给飞书群设置");
  await setChatSettings(app, "lark", chatId, { audiences: audiences.length ? [...new Set(audiences)] : undefined });
  return chatAnswers(app, chatId, userId);
}
