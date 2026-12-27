import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import {
  ACTIVE_CONNECTION_STORAGE_KEY,
  CONNECTIONS_STORAGE_KEY,
  DEFAULT_LOCAL_URL,
  newConnectionId,
  normalizeConnections,
  normalizeOmemUrl,
  type OmemConnection,
  originPattern,
  resolveEndpoint
} from "../shared/connections";
import { getStorageItems, setStorageItems } from "../shared/extension-storage";
import {
  browserSession,
  type ClipRequest,
  type ClipResponse,
  type ConversationDetail,
  type ConversationTurn,
  OmemError,
  type OmemMe,
  type OmemPeer,
  type OmemSpace,
  pollLogin,
  type RecordingImportResponse,
  type RecordingTarget,
  requestFor,
  startLogin
} from "../shared/omem-client";
import { type DemoInfo, type DemoList, type DemoOrganize, normalizeDemo, normalizeDemoList } from "../shared/demo";
import type { ImportRequest } from "../shared/recording/recording";
import type { WalkAnswer } from "../shared/pick/walk";

export type ConnectionStatus = { state: "idle" } | { state: "checking" } | { state: "ok"; me: OmemMe } | { state: "error"; message: string; relogin: boolean };

export interface PendingLogin {
  connectionId: string;
  code: string;
  url: string;
  browserUser: string | null;
}

const LOGIN_CLIENT = "omem 浏览器扩展（Chrome）";

/** 侧边栏顶部的 omem 连接：存多条、切换、登录、检查状态、列空间和设备、发送。 */
export function useOmem() {
  const connections = shallowRef<OmemConnection[]>([]);
  const activeId = ref<string>("");
  const status = ref<ConnectionStatus>({ state: "idle" });
  const spaces = ref<OmemSpace[]>([]);
  const pending = ref<PendingLogin | null>(null);
  const loaded = ref(false);
  let loginAbort: AbortController | null = null;
  let checkSeq = 0;

  const active = computed(() => connections.value.find((item) => item.id === activeId.value) ?? null);
  const account = computed(() => status.value.state === "ok" && active.value
    ? JSON.stringify([active.value.id, status.value.me.id]) : "");
  const writableSpaces = computed(() => {
    if (status.value.state !== "ok") return [];
    const writes = status.value.me.writes;
    return writes === null ? spaces.value : spaces.value.filter((space) => writes.includes(space.id));
  });
  const space = computed(() => {
    const preferred = active.value?.space;
    return writableSpaces.value.find((item) => item.id === preferred)?.id ?? writableSpaces.value.find((item) => item.id === "personal")?.id ?? writableSpaces.value[0]?.id ?? "";
  });

  // 管理页可能给同一个连接重新登录，配对设备还依赖中转连接的登录。凭据变化时立即清掉旧账号的对话。
  function endpoint() {
    try { return active.value ? resolveEndpoint(active.value, connections.value) : null; }
    catch { return null; }
  }

  const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== "local" || !(CONNECTIONS_STORAGE_KEY in changes || ACTIVE_CONNECTION_STORAGE_KEY in changes)) return;
    const before = endpoint();
    if (CONNECTIONS_STORAGE_KEY in changes) connections.value = normalizeConnections(changes[CONNECTIONS_STORAGE_KEY].newValue);
    if (ACTIVE_CONNECTION_STORAGE_KEY in changes) activeId.value = String(changes[ACTIVE_CONNECTION_STORAGE_KEY].newValue ?? "");
    const after = endpoint();
    if (ACTIVE_CONNECTION_STORAGE_KEY in changes || before?.token !== after?.token || before?.base !== after?.base) void check();
  };

  onMounted(async () => {
    const items = await getStorageItems(chrome.storage.local, [CONNECTIONS_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY]).catch(() => ({}) as Record<string, unknown>);
    connections.value = normalizeConnections(items[CONNECTIONS_STORAGE_KEY]);
    activeId.value = typeof items[ACTIVE_CONNECTION_STORAGE_KEY] === "string" ? (items[ACTIVE_CONNECTION_STORAGE_KEY] as string) : connections.value[0]?.id ?? "";
    loaded.value = true;
    chrome.storage.onChanged.addListener(onStorage);
    await check();
  });
  onBeforeUnmount(() => {
    chrome.storage.onChanged.removeListener(onStorage);
    loginAbort?.abort();
  });

  async function persist(next: OmemConnection[]): Promise<void> {
    connections.value = next;
    // 响应式数组直接存会变成 {"0": …}，先转成普通对象。
    await setStorageItems(chrome.storage.local, { [CONNECTIONS_STORAGE_KEY]: JSON.parse(JSON.stringify(next)) });
  }

  async function update(id: string, patch: Partial<OmemConnection>): Promise<void> {
    await persist(connections.value.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  }

  async function setActive(id: string): Promise<void> {
    activeId.value = id;
    await setStorageItems(chrome.storage.local, { [ACTIVE_CONNECTION_STORAGE_KEY]: id });
    await check();
  }

  async function setSpace(id: string): Promise<void> {
    if (active.value) await update(active.value.id, { space: id });
  }

  /** 读 /api/me 和空间；连接切换、登录后、出错重试时调用。只采用最新一次的结果。 */
  async function check(): Promise<void> {
    const seq = ++checkSeq;
    const connection = active.value;
    spaces.value = [];
    if (!connection) {
      status.value = { state: "idle" };
      return;
    }
    // 没有令牌就算没登录：本机的 omem 会把不带 Origin 的读请求当成本机网页放行，
    // 读得到 /api/me 不代表写得进去（写请求带着扩展的 Origin，会被拒绝）。
    if (connection.kind !== "peer" && !connection.token) {
      status.value = { state: "error", message: "还没有登录", relogin: true };
      return;
    }
    status.value = { state: "checking" };
    try {
      const request = requestFor(connection, connections.value);
      const [me, list] = await Promise.all([request<OmemMe>("/api/me"), request<OmemSpace[]>("/api/spaces")]);
      if (seq !== checkSeq) return;
      spaces.value = list.map((item) => ({ id: item.id, name: item.name }));
      status.value = { state: "ok", me };
    } catch (error) {
      if (seq !== checkSeq) return;
      const relogin = error instanceof OmemError && error.status === 401;
      const noToken = connection.kind !== "peer" && !connection.token;
      status.value = { state: "error", message: noToken ? "还没有登录" : (error as Error).message, relogin: relogin || noToken };
    }
  }

  /** 访问 omem 地址需要这个主机的权限；必须在点击里直接申请。 */
  async function ensurePermission(url: string): Promise<boolean> {
    const origins = [originPattern(url)];
    if (await chrome.permissions.contains({ origins })) return true;
    return chrome.permissions.request({ origins });
  }

  async function addDirect(kind: "local" | "remote", name: string, urlInput: string): Promise<OmemConnection> {
    const url = normalizeOmemUrl(urlInput || DEFAULT_LOCAL_URL);
    if (!(await ensurePermission(url))) throw new Error("没有授权访问这个地址");
    const connection: OmemConnection = { id: newConnectionId(), name: name.trim() || (kind === "local" ? "本机" : new URL(url).host), kind, url, token: "", createdAt: Date.now() };
    await persist([...connections.value, connection]);
    await setActive(connection.id);
    await login(connection.id);
    return connection;
  }

  async function addPeer(via: string, peer: string, name: string): Promise<void> {
    const connection: OmemConnection = { id: newConnectionId(), name: name.trim() || peer, kind: "peer", url: "", token: "", via, peer, createdAt: Date.now() };
    await persist([...connections.value, connection]);
    await setActive(connection.id);
  }

  async function listPeers(via: string): Promise<OmemPeer[]> {
    const connection = connections.value.find((item) => item.id === via);
    if (!connection) return [];
    const result = await requestFor(connection, connections.value)<{ peers: OmemPeer[] }>("/api/peers");
    return result.peers;
  }

  /**
   * omem 的命令行登录：拿确认码、打开确认页，浏览器里已登录的话点「允许」就行；
   * 这里每 2 秒问一次，批准后拿到令牌存进这条连接。10 分钟没批准就作废。
   */
  async function login(id: string): Promise<void> {
    const connection = connections.value.find((item) => item.id === id);
    if (!connection || connection.kind === "peer") return;
    if (!(await ensurePermission(connection.url))) throw new Error("没有授权访问这个地址");
    loginAbort?.abort();
    const abort = new AbortController();
    loginAbort = abort;
    const started = await startLogin(connection.url, LOGIN_CLIENT);
    const browserUser = (await browserSession(connection.url))?.name ?? null;
    pending.value = { connectionId: id, code: started.code, url: started.url, browserUser };
    await chrome.tabs.create({ url: started.url });
    const deadline = Date.parse(started.expiresAt) || Date.now() + 10 * 60_000;
    try {
      while (!abort.signal.aborted && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (abort.signal.aborted) return;
        const result = await pollLogin(connection.url, started.code, started.secret);
        if (result.status === "done") {
          await update(id, { token: result.token, user: result.user });
          if (activeId.value === id) await check();
          return;
        }
      }
      if (!abort.signal.aborted) throw new Error("确认码已过期，重新连接");
    } finally {
      if (pending.value?.connectionId === id) pending.value = null;
    }
  }

  function cancelLogin(): void {
    loginAbort?.abort();
    pending.value = null;
  }

  async function remove(id: string): Promise<void> {
    // 经它转发的设备连接一起删掉，否则它们没有地方可走。
    const next = connections.value.filter((item) => item.id !== id && item.via !== id);
    await persist(next);
    if (!next.some((item) => item.id === activeId.value)) await setActive(next[0]?.id ?? "");
  }

  async function rename(id: string, name: string): Promise<void> {
    if (name.trim()) await update(id, { name: name.trim() });
  }

  /** 发「选择」页的内容：默认发到选中的空间；演示中由调用方指定演示的空间和对话（shared/demo.ts clipForDemo）。 */
  async function send(clip: Omit<ClipRequest, "space"> & { space?: string }): Promise<ClipResponse> {
    const connection = active.value;
    if (!connection) throw new Error("还没有连接 omem");
    const target = clip.space || space.value;
    if (!target) throw new Error("这个账号没有可以写入的空间");
    return requestFor(connection, connections.value)<ClipResponse>("/api/clips", { body: { ...clip, space: target }, timeoutMs: 120_000 });
  }

  /** 现在的演示和最近几次；不是本人（403）、旧版 omem 没有这个接口（404）时当作没有演示。 */
  async function demos(): Promise<DemoList> {
    const connection = active.value;
    if (!connection || status.value.state !== "ok" || status.value.me.id !== "owner") return { current: null, recent: [] };
    try {
      return normalizeDemoList(await requestFor(connection, connections.value)<unknown>("/api/demos"));
    } catch (error) {
      if (error instanceof OmemError && (error.status === 403 || error.status === 404)) return { current: null, recent: [] };
      throw error;
    }
  }

  async function startDemo(body: { goal: string; contextId?: string; itemId?: string }): Promise<DemoInfo> {
    const connection = active.value;
    if (!connection) throw new Error("还没有连接 omem");
    const demo = normalizeDemo(await requestFor(connection, connections.value)<unknown>("/api/demos", { body }));
    if (!demo) throw new Error("omem 没有回答演示的状态");
    return demo;
  }

  /** 结束演示：omem 收进飞书消息和远程录制，整理时交给助手（回答里有对话 id）。 */
  async function stopDemo(id: string, organize: DemoOrganize): Promise<{ demo: DemoInfo | null; conversationId: string }> {
    const connection = active.value;
    if (!connection) throw new Error("还没有连接 omem");
    const result = await requestFor(connection, connections.value)<{ demo: unknown; conversationId: string }>(`/api/demos/${encodeURIComponent(id)}/stop`, { body: { organize }, timeoutMs: 60_000 });
    return { demo: normalizeDemo(result.demo), conversationId: result.conversationId };
  }

  /** 预览和发送用同一个连接与凭据。读截图期间切换账号时，旧请求也不会被转到新地址。 */
  const recordingDestination = computed(() => {
    const connection = active.value;
    const target = endpoint();
    if (!connection || !target || status.value.state !== "ok" || status.value.me.id !== "owner") return null;
    const request = requestFor(connection, connections.value);
    return {
      key: JSON.stringify([account.value, target.base]),
      send: (body: ImportRequest) => request<RecordingImportResponse>("/api/remote/recordings/import", { body, timeoutMs: 180_000 })
    };
  });

  /** 录制可以接着的关注（只有本人看得到）和进行中的事项；读不到就当没有。 */
  async function recordingTargets(): Promise<RecordingTarget[]> {
    const connection = active.value;
    if (!connection) return [];
    const request = requestFor(connection, connections.value);
    const [contexts, items] = await Promise.all([
      request<Array<{ id: string; kind: string; name: string; status: string }>>("/api/listen").catch(() => []),
      request<Array<{ id: string; title: string }>>("/api/items").catch(() => [])
    ]);
    return [
      ...contexts.filter((c) => c.kind !== "default" && c.status === "active").map((c): RecordingTarget => ({ kind: "context", id: c.id, name: c.name })),
      ...items.slice(0, 50).map((i): RecordingTarget => ({ kind: "item", id: i.id, name: i.title }))
    ];
  }

  async function conversation(id: string, signal?: AbortSignal): Promise<ConversationDetail> {
    const connection = active.value;
    if (!connection || !account.value) throw new Error("请先连接 omem");
    return requestFor(connection, connections.value)<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`, { signal });
  }

  /** 追问只向原会话追加文字。不要重传快照，也不把当前网页或新选的空间带到原会话里。 */
  async function followUp(conversationId: string, text: string): Promise<ConversationTurn> {
    const connection = active.value;
    if (!connection || !account.value) throw new Error("请先连接 omem");
    return requestFor(connection, connections.value)<ConversationTurn>("/api/ask", { body: { conversationId, text } });
  }

  /** 对话没有在跑的轮次、也还没等到回复时才查运行，区分排队和失败。 */
  async function turnStatus(id: string, signal: AbortSignal) {
    const connection = active.value;
    if (!connection || !account.value) return;
    const result = await requestFor(connection, connections.value)<{ run: { status: string; error?: string } }>(
      `/api/runs/${encodeURIComponent(id)}?after=2147483647`, { signal });
    return result.run;
  }

  /** 这个地址是不是本人能看的原型预览：是就给原型和场景，不是（404）或旧版 omem 没有这个接口时为 null。 */
  async function protoTarget(url: string): Promise<ProtoTarget | null> {
    const connection = active.value;
    if (!connection || status.value.state !== "ok") return null;
    try {
      return await requestFor(connection, connections.value)<ProtoTarget>(`/api/uidesign/comment-target?url=${encodeURIComponent(url)}`);
    } catch (error) {
      if (error instanceof OmemError && (error.status === 404 || error.status === 403)) return null;
      throw error;
    }
  }

  /** 「提给原型」：一条 extension 来源的批注（原型的 POST /api/uidesign/protos/:id/comments）。 */
  async function protoComment(protoId: string, body: ProtoCommentRequest): Promise<{ seq: number }> {
    const connection = active.value;
    if (!connection) throw new Error("还没有连接 omem");
    return requestFor(connection, connections.value)<{ seq: number }>(`/api/uidesign/protos/${encodeURIComponent(protoId)}/comments`, { body: { ...body, source: "extension" }, timeoutMs: 120_000 });
  }

  /**
   * 「走查」（shared/pick/walk.ts）：不带 probe 时问这一页按哪个空间、哪份规范查，带上页面快照（采集结果的 JSON 文本）时检查并存下。
   * 快照最多 3 MB，经设备转发时也要传过去，所以等久一点。
   */
  async function walk(body: { url: string; space?: string; baseline?: string; probe?: string; width?: number }): Promise<WalkAnswer> {
    const connection = active.value;
    if (!connection) throw new Error("还没有连接 omem");
    return requestFor(connection, connections.value)<WalkAnswer>("/api/uidesign/walk", { body, timeoutMs: body.probe ? 120_000 : 30_000 });
  }

  /** 改检查里问题的状态（走查里“忽略”，可同时记成规范的例外）：逐条返回改成了什么，或没改的原因。 */
  async function updateFindings(updates: Array<{ id: string; status: "open" | "fixed" | "ignored"; note?: string; exception?: boolean }>): Promise<Array<{ id: string; status: string; proposal?: string; error?: string }>> {
    const connection = active.value;
    if (!connection) throw new Error("还没有连接 omem");
    const result = await requestFor(connection, connections.value)<{ results: Array<{ id: string; status: string; proposal?: string; error?: string }> }>("/api/uidesign/findings/status", { body: { updates } });
    return result.results;
  }

  /** 在浏览器里打开 omem 的某一页；peer 没有直接的网页地址。 */
  function webUrl(hash: string): string | null {
    const connection = active.value;
    if (!connection) return null;
    const { web } = resolveEndpoint(connection, connections.value);
    return web ? `${web}/#${hash}` : null;
  }

  return {
    account,
    active,
    activeId,
    addDirect,
    addPeer,
    cancelLogin,
    check,
    connections,
    conversation,
    followUp,
    turnStatus,
    demos,
    recordingDestination,
    listPeers,
    loaded,
    login,
    pending,
    protoComment,
    protoTarget,
    recordingTargets,
    remove,
    rename,
    send,
    setActive,
    setSpace,
    space,
    spaces: writableSpaces,
    startDemo,
    status,
    stopDemo,
    updateFindings,
    walk,
    webUrl
  };
}

export type OmemContext = ReturnType<typeof useOmem>;

/** 当前标签页对应的原型（omem 的 GET /api/uidesign/comment-target）。 */
export interface ProtoTarget {
  proto: { id: string; title: string; version: number; status: string };
  scene: string | null;
}

/** 「提给原型」发给 omem 的内容（shared/pick/pick-proto.ts 整理，截图另转成 base64）。 */
export interface ProtoCommentRequest {
  body: string;
  pageUrl: string;
  selector?: string;
  anchor?: { text?: string; rect?: { x: number; y: number; w: number; h: number }; viewport?: { w: number; h: number } };
  note?: string;
  image?: { data: string; name: string };
}
