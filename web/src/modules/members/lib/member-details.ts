import { computed, nextTick, ref, watch } from "vue";
import type { Routine } from "../../work/lib/routine";
import { get } from "../../../api";
import { fmtTime, state } from "../../../store";
import { accessKey, hasCap, moduleOn } from "../../../lib/caps";
import type { Capability } from "./capability-areas";
import type { MemberCapsData } from "../components/MemberCaps.vue";
import type { Ref, ComputedRef } from "vue";

type Identity = { channel: string; externalId: string; kind: "login" | "alias"; display: string; provider: string };
export type User = { id: string; name: string; role: string; status: "active" | "pending"; email: string | null; avatar: string | null; loginAny: boolean; disabledAt: string | null; createdAt: string; lastSeenAt: string | null; identities: Identity[]; canEditMemberships?: boolean; spaces: { space: string; name: string; kind?: string; role: string }[] };
export type Invite = { id: string; role: string; spaces: { space: string; role: string }[]; allowAny: boolean; note: string; createdAt: string; expiresAt: string; usedBy: string | null; usedAt: string | null; revokedAt: string | null };
/**
 * One account on a platform, as one chip: the id it logs in with and the ids the bots know it by
 * (Feishu gives each app its own open_id). Unbinding one alone changes nothing: the next login links it again.
 */
export type Account = { key: string; provider: string; display: string; ids: Identity[] };
export function accounts(u: User): Account[] {
  const out = new Map<string, Account>();
  for (const i of u.identities) {
    const key = `${i.channel}:${i.display || i.externalId}`;
    const a = out.get(key) ?? { key, provider: i.provider, display: i.display || i.externalId, ids: [] };
    a.ids.push(i);
    out.set(key, a);
  }
  return [...out.values()];
}
export const idsHint = (a: Account) => a.ids.map((i) => `${i.kind === "alias" ? "机器人里认人用" : "登录用"}：${i.externalId}`).join("\n");

export function useMemberCapabilities(users: Ref<User[] | null>) {
  // ---- 能做什么 (components/MemberCaps.vue, src/kernel/identity/capabilities.ts) ----------------------------------
  // An older server has no capabilities: then neither the entry nor the line on each row shows.
  const mayManage = computed(() => !!state.me && hasCap("settings.members"));
  const catalog = ref<Capability[] | null>(null);
  /** How many capabilities each member has set apart from the preset, for the line on the row. */
  const overrideCount = ref<Record<string, number>>({});
  const capsFor = ref<User | null>(null);
  let seq = 0;
  async function loadCaps(list: User[]) {
    const n = ++seq, viewer = accessKey();
    if (!mayManage.value) return;
    if (!catalog.value) {
      const caps = await get<Capability[]>("/api/capabilities").catch(() => null);
      if (n !== seq || viewer !== accessKey()) return;
      catalog.value = caps;
    }
    if (!catalog.value) return;
    const people = list.filter((x) => x.role !== "owner" && x.status !== "pending");
    const counts = await Promise.all(people.map((x) => get<MemberCapsData>(`/api/members/${encodeURIComponent(x.id)}/capabilities`).then((d) => d.overrides.length).catch(() => null)));
    if (n !== seq || viewer !== accessKey()) return;
    overrideCount.value = Object.fromEntries(people.flatMap((x, n) => (counts[n] === null ? [] : [[x.id, counts[n]!]])));
  }
  async function capsSaved(u: User, d: MemberCapsData) {
    overrideCount.value = { ...overrideCount.value, [u.id]: d.overrides.length };
    // The preset is the global role: the row and the role list follow it.
    if (d.preset !== u.role) users.value = await get<User[]>("/api/users").catch(() => users.value);
  }

  return { mayManage, catalog, overrideCount, capsFor, loadCaps, capsSaved };
}

export function useMemberDetails(users: Ref<User[] | null>, invites: Ref<Invite[]>, mayManage: ComputedRef<boolean>) {
  const userName = (id: string) => (id === "owner" ? "本人" : users.value?.find((u) => u.id === id)?.name ?? id);
  const inviteStatus = (i: Invite) => (i.revokedAt ? "已撤销" : i.usedAt ? `${userName(i.usedBy ?? "")} 已使用` : Date.parse(i.expiresAt) <= Date.now() ? "已过期" : `${fmtTime(i.expiresAt, false)} 前有效`);
  const isOwner = computed(() => state.me?.role === "owner");
  // What is folded: one person at a time, the invite and add-by-email forms, the roles table.
  const openUser = ref<string | null>(null);
  /** The member whose notification outlets are open under their row (components/NotifyOutlets with `user`). */
  const outletsFor = ref<string | null>(null);
  const showInvite = ref(false);
  const showAhead = ref(false);
  const showRoles = ref(false);
  // The routine work on a member's own lines (src/context/items/members/member-routine.ts), read when their row opens.
  // null: the server could not say (an older one has no such interface: then the line does not show).
  const routines = ref<Record<string, Routine | null>>({});
  /** The member whose 成员的助手 items are open under their row (components/MemberAssistSettings with `user`; the owner's alone). */
  const assistFor = ref<string | null>(null);
  /** The card on top asks for a member: open their row with those items, and bring it into view. */
  function openAssist(id: string) {
    openUser.value = id;
    assistFor.value = id;
    void nextTick(() => document.getElementById(`member-${id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }
  watch(openUser, async (id) => {
    const u = id ? users.value?.find((x) => x.id === id) : null;
    if (!u || u.role === "owner" || !mayManage.value || !moduleOn("lines") || id! in routines.value) return;
    try {
      routines.value = { ...routines.value, [u.id]: await get<Routine>(`/api/work/routine?user=${encodeURIComponent(u.id)}`) };
    } catch (e) {
      if ((e as { status?: number }).status !== 404) routines.value = { ...routines.value, [u.id]: null };
    }
  });
  // A member's own 关注 (观察自己的群, docs/v2/context/team-work.md 第 3 节), read-only for the owner: read when their row opens.
  type MemberListens = { allowed: boolean; skipped: { at: string; reason: string } | null; contexts: { id: string; name: string; kind: string; status: string; groups: { name: string }[] }[] };
  const listens = ref<Record<string, MemberListens | null>>({});
  watch(openUser, async (id) => {
    const u = id ? users.value?.find((x) => x.id === id) : null;
    if (!u || u.role === "owner" || !isOwner.value || !moduleOn("intake") || id! in listens.value) return;
    listens.value = { ...listens.value, [u.id]: await get<MemberListens>(`/api/members/${encodeURIComponent(u.id)}/listen`).catch(() => null) };
  });
  const listenTitle = (l: MemberListens["contexts"][number]) => `${l.status === "active" ? "关注中" : "已暂停"}：${l.groups.map((g) => g.name).join("、") || "还没有群"}`;
  // 自己的规则 (src/loops/rules/members/personal.ts `ownRuleUsage`): how many and how much, never what they say.
  type OwnRuleUsage = { allowed: boolean; ai: boolean; rules: number; enabled: number; fired: number; aiRuns: number };
  const ownRules = ref<Record<string, OwnRuleUsage | null>>({});
  async function loadOwnRules(id: string) {
    ownRules.value = { ...ownRules.value, [id]: await get<OwnRuleUsage>(`/api/members/${encodeURIComponent(id)}/rules`).catch(() => null) };
  }
  watch(openUser, (id) => {
    const u = id ? users.value?.find((x) => x.id === id) : null;
    if (u && u.role !== "owner" && isOwner.value && moduleOn("rules") && !(u.id in ownRules.value)) void loadOwnRules(u.id);
  });
  const ownRulesLine = (r: OwnRuleUsage) =>
    !r.rules ? (r.allowed ? `能管自己的规则${r.ai ? "，规则里能用 AI" : ""}，还没有建` : "没给“管自己的规则”")
      : `${r.rules} 条${r.enabled < r.rules ? `（开着 ${r.enabled} 条）` : ""}，近 7 天触发 ${r.fired} 次、起了 ${r.aiRuns} 次 AI${!r.allowed ? "；权限收回了，都不触发" : !r.ai ? "；没给“自己的规则里用 AI”" : ""}`;
  const liveInvites = computed(() => invites.value.filter((i) => !i.revokedAt && !i.usedAt && Date.parse(i.expiresAt) > Date.now()).length);
  /** Names by id, for who a credential is lent to (components/CredentialHolds). */
  const names = computed(() => Object.fromEntries((users.value ?? []).map((u) => [u.id, u.name])));
  const initial = (name: string) => [...(name.trim() || "?")][0].toUpperCase();

  return {
    userName, inviteStatus, isOwner, openUser, outletsFor, showInvite, showAhead, showRoles, routines, assistFor,
    openAssist, listens, listenTitle, ownRules, ownRulesLine, loadOwnRules, liveInvites, names, initial,
  };
}
