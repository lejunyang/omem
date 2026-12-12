import { resolveEndpoint, type OmemConnection, type ResolvedEndpoint } from "../../shared/connections.ts";
import { MockCache, mockCacheScope } from "../../shared/mock/mock-cache.ts";
import { subscribeMockEvents, type MockEvent } from "../../shared/mock/mock-events.ts";
import { OmemError, omemRequest } from "../../shared/omem-client.ts";
import { normalizeMockConversationReply } from "../../shared/mock/panel/mock-conversations.ts";
import { clipBody, redactUrl } from "../../shared/recording/recording.ts";
import { mockSetDetail, snapshotOf, type MockAssistInput, type MockDecision, type MockLocation, type MockProposal,
  type MockProposalPreview, type MockRevision, type MockSet, type MockSetSummary, type MockSnapshot } from "../../shared/mock/mock-sync-types.ts";

export type * from "../../shared/mock/mock-sync-types.ts";
export type { MockEvent } from "../../shared/mock/mock-events.ts";

const local = new MockCache("local");
const setPath = (id: string) => "/api/mocks/" + encodeURIComponent(id);
const isLocal = (id: string) => id.startsWith("local-");
const disconnected = (error: unknown) => error instanceof OmemError && error.status === 0;
type Saved = Pick<MockSetSummary, "id" | "space" | "revision">;

/** 两个入口都按 id 升序翻页。中途断线时调用方仍能读到上次完整的列表。 */
async function pages<T extends { id: string }>(read: (after: string) => Promise<T[]>) {
  const rows: T[] = [];
  let page: T[];
  do {
    page = await read(rows.at(-1)?.id ?? "");
    rows.push(...page);
  } while (page.length === 100);
  return rows;
}

async function localSet(id: string) {
  const set = await local.get(id);
  if (!set) throw new OmemError("本地集不存在", 404);
  return set;
}

/** 为一次选定的连接创建实例；切换连接或重新登录时重建。空连接可读写本地集。 */
export class MockSync {
  private endpoint?: ResolvedEndpoint;
  private cache?: Promise<MockCache>;

  constructor(connection: OmemConnection | null, all: OmemConnection[] = []) {
    if (connection) {
      const endpoint = resolveEndpoint(connection, all);
      if (endpoint.token) {
        this.endpoint = endpoint;
        this.cache = mockCacheScope(connection.id, endpoint.base, endpoint.token).then(scope => new MockCache(scope));
      }
    }
  }

  private online() {
    if (!this.endpoint) throw new OmemError("请先登录 omem", 401);
    return this.endpoint;
  }

  private async handleFailure(error: unknown): Promise<never> {
    // 服务端拒绝访问后，下一次离线也不再显示此前读过的数据。
    if (error instanceof OmemError && [401, 403].includes(error.status)) await (await this.cache)?.clear();
    throw error;
  }

  private async request<T>(path: string, init?: Parameters<typeof omemRequest>[2]) {
    return omemRequest<T>(this.online(), path, init).catch(error => this.handleFailure(error));
  }

  /** 远程写和本连接的读共用锁。写失败不排队重放，由调用者保留编辑稿。 */
  private async connected<T>(work: (cache: MockCache) => Promise<T>) {
    this.online();
    const cache = (await this.cache)!;
    return cache.exclusive(() => work(cache));
  }

  async list(url: string): Promise<{ sets: MockSetSummary[]; offline: boolean }> {
    const page = new URL(url);
    const localSets = await local.list(page);
    if (!this.cache) return { sets: localSets, offline: true };
    return this.connected(async cache => {
      try {
        const sets = await pages<MockSetSummary>(async after => {
          const params = new URLSearchParams({ site: page.hostname, path: page.pathname, after });
          return (await this.request<{ sets: MockSetSummary[] }>("/api/mocks?" + params)).sets;
        });
        await cache.replaceList(page, sets);
        return { sets: [...sets, ...localSets], offline: false };
      } catch (error) {
        if (!disconnected(error)) throw error;
        return { sets: [...await cache.list(page), ...localSets], offline: true };
      }
    });
  }

  /**
   * 不按站点：本人在这个连接上能读的全部集，加上这台浏览器里的本地集（管理页的列表）。
   * 断线时退回缓存里见过的；没有连接时只有本地集。
   */
  async listAll(): Promise<{ sets: MockSetSummary[]; offline: boolean }> {
    const localSets = await local.all();
    if (!this.cache) return { sets: localSets, offline: true };
    return this.connected(async cache => {
      try {
        const sets = await pages<MockSetSummary>(async after => (await this.request<{ sets: MockSetSummary[] }>("/api/mocks?" + new URLSearchParams({ after }))).sets);
        return { sets: [...sets, ...localSets], offline: false };
      } catch (error) {
        if (!disconnected(error)) throw error;
        return { sets: [...await cache.all(), ...localSets], offline: true };
      }
    });
  }

  /** 列表已给出版本时直接复用同版详情；省略版本会向宿主取最新。 */
  async get(id: string, revision?: number): Promise<MockSet> {
    if (isLocal(id)) return localSet(id);
    return this.connected(async cache => {
      const cached = await cache.get(id);
      if (cached?.updatedAt && revision === cached.revision) return cached;
      try {
        const set = await this.request<MockSet>(setPath(id));
        await cache.save(set);
        return set;
      } catch (error) {
        if (disconnected(error) && cached && (revision === undefined || revision === cached.revision)) return cached;
        if (error instanceof OmemError && error.status === 404) await cache.remove(id);
        throw error;
      }
    });
  }

  /** space 为 null 时在这台浏览器新建；发布本地集须显式指定目标空间。 */
  async create(space: string | null, data: MockSnapshot, note = "新建集"): Promise<Saved> {
    const snapshot = snapshotOf(data);
    if (space === null) {
      const saved = { id: "local-" + crypto.randomUUID(), space, revision: 1 };
      await local.save(mockSetDetail(snapshot, saved), { localNote: note });
      return saved;
    }
    return this.saveRemote("/api/mocks", "POST", snapshot, { space, note });
  }

  async publishLocal(id: string, space: string) { return this.create(space, await localSet(id)); }

  private saveRemote(path: string, method: string, data: MockSnapshot, fields: { space: string; note: string } | { baseRevision: number; note: string }) {
    return this.connected(async cache => {
      const saved = await this.request<Saved>(path, { method, body: { ...data, ...fields } });
      // 宿主只返回版本号；缓存保留宿主规范化后的字段，不编造更新人、时间。
      const snapshot = { ...data, name: data.name.trim(), repo: data.repo?.trim() ?? null,
        sites: data.sites.map(site => ({ ...site, host: site.host.toLowerCase() })) };
      await cache.save(mockSetDetail(snapshot, saved), { sitesChanged: true });
      return saved;
    });
  }

  private async editLocal(id: string, baseRevision: number, data: MockSnapshot, note: string) {
    const current = await localSet(id);
    if (current.revision !== baseRevision) throw new OmemError("本地集已更新，请重新读取", 409, current.revision);
    const saved = { id, space: null, revision: baseRevision + 1 };
    await local.save(mockSetDetail(data, saved), { localNote: note });
    return saved;
  }

  async update(id: string, baseRevision: number, data: MockSnapshot, note = "保存集") {
    const snapshot = snapshotOf(data);
    if (isLocal(id)) return local.exclusive(() => this.editLocal(id, baseRevision, snapshot, note));
    return this.saveRemote(setPath(id), "PUT", snapshot, { baseRevision, note });
  }

  async remove(id: string, baseRevision: number) {
    if (isLocal(id)) return local.exclusive(async () => {
      const current = await localSet(id);
      if (current.revision !== baseRevision) throw new OmemError("集已更新", 409, current.revision);
      await local.remove(id);
    });
    return this.connected(async cache => {
      // 宿主删除时尚未原子校验版本，先用最新详情发现已发生的冲突。
      const latest = await this.request<MockSet>(setPath(id));
      if (latest.revision !== baseRevision) throw new OmemError("集已更新", 409, latest.revision);
      await this.request(setPath(id), { method: "DELETE", body: { baseRevision } });
      await cache.remove(id);
    });
  }

  async revisions(id: string) {
    if (isLocal(id)) return local.revisions(id);
    return (await this.request<{ revisions: MockRevision[] }>(setPath(id) + "/revisions")).revisions;
  }

  async revert(id: string, revision: number, baseRevision: number) {
    if (isLocal(id)) return local.exclusive(async () => {
      const entry = await local.revision(id, revision);
      if (!entry) throw new OmemError("找不到这一版本", 404);
      return this.editLocal(id, baseRevision, snapshotOf(entry.set), "恢复第 " + revision + " 版");
    });
    return this.connected(async cache => {
      const saved = await this.request<Saved>(setPath(id) + "/revert", { body: { revision, baseRevision } });
      await cache.remove(id);
      return saved;
    });
  }

  proposals(id: string) {
    return pages<MockProposal>(async after => (await this.request<{ proposals: MockProposal[] }>(
      setPath(id) + "/proposals?" + new URLSearchParams({ after }))).proposals);
  }

  preview(id: string, proposal: string) {
    return this.request<MockProposalPreview>(setPath(id) + "/proposals?" + new URLSearchParams({ proposal }));
  }

  decide(id: string, proposal: string, decision: "accept" | "reject") {
    return this.connected(async cache => {
      const outcome = await this.request<MockDecision>(setPath(id) + "/proposals/" + encodeURIComponent(proposal) + "/" + decision, { method: "POST" });
      if (decision === "accept") await cache.remove(id);
      return outcome;
    });
  }

  async location(url: string): Promise<MockLocation[]> {
    if (!this.cache) return [];
    const page = new URL(url);
    const address = page.origin + page.pathname;
    return this.connected(async cache => {
      try {
        const { matches } = await this.request<{ matches: MockLocation[] }>("/api/browser/site?" + new URLSearchParams({ url: address }));
        await cache.saveLocation(address, matches);
        return matches;
      } catch (error) {
        if (disconnected(error)) return await cache.location(address) ?? [];
        throw error;
      }
    });
  }

  assist(input: MockAssistInput) {
    // 采样出浏览器前沿用录制的遮盖规则，只发送宿主接受的字段。
    const samples = input.samples.slice(-60).map(sample => {
      const request = clipBody(sample.requestBody);
      const response = clipBody(sample.responseBody);
      return { method: sample.method, url: redactUrl(sample.url), status: sample.status, contentType: sample.contentType,
        requestBody: request.body, responseBody: response.body, truncated: sample.truncated || request.truncated || response.truncated };
    });
    const clues = (paths?: string[]) => paths?.slice(0, 60).flatMap(path => {
      if (!URL.canParse(path, input.pageUrl)) return [];
      const url = new URL(path, input.pageUrl);
      return ["http:", "https:"].includes(url.protocol) ? [redactUrl(url.href).slice(0, 2048)] : [];
    });
    return this.request<{ conversationId: string; runId: string; browserIgnored?: string }>("/api/mocks/assist", {
      body: { ...input, samples, pageUrl: redactUrl(input.pageUrl),
        clues: { scripts: clues(input.clues?.scripts), apiPaths: clues(input.clues?.apiPaths) } }
    });
  }

  /**
   * 读当前用户的 Mock 对话（以 omem 为准）：有集时读这个集上的当前对话；没有集时按 assist 返回的对话 id 读。
   * 返回的形状不对按接口失败处理（抛错），调用方退回缓存。
   */
  async conversation(target: { setId: string } | { conversationId: string }) {
    const path = "setId" in target ? setPath(target.setId) + "/conversation"
      : "/api/mocks/conversation?" + new URLSearchParams({ conversationId: target.conversationId });
    const reply = normalizeMockConversationReply(await this.request<unknown>(path));
    if (!reply) throw new OmemError("omem 返回的对话格式不对", 502);
    return reply;
  }

  async subscribe(onEvent: (event: MockEvent) => void, signal: AbortSignal) {
    return subscribeMockEvents(this.online(), onEvent, signal).catch(error => this.handleFailure(error));
  }
}
