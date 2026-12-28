import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ask } from "../../kernel/agent/jobs.ts";
import { can } from "../../kernel/identity/permissions.ts";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { getSpace } from "../../core/spaces.ts";
import { OWNER, personalSpaceId } from "../../core/users.ts";
import { HttpError, now } from "../../core/util.ts";
import { redactBody, redactUrl } from "../../adapters/remote/recording/redact.ts";
import { browserBridge, browserId } from "../../adapters/remote/bridge/browser-bridge.ts";
import { importText } from "../../context/sources/import.ts";
import { assistConversation, readMockConversation, type SetRow } from "./conversation.ts";
import { mockContentSchema } from "./schema.ts";
import { resolveBrowserSite } from "./sites.ts";
import { parseMock } from "./store.ts";

const address = z.url({ protocol: /^https?$/ }).max(8192);
const bodyText = z.string().max(32 * 1024);
const clueList = z.array(z.string().min(1).max(2048)).max(60);
const assistBody = z.strictObject({
  setId: z.string().min(1).max(100).optional(),
  fresh: z.boolean().optional(),
  browser: browserId.optional(),
  space: z.string().min(1).max(100).optional(),
  pageUrl: address, pageTitle: z.string().max(500).optional(),
  sceneId: mockContentSchema.shape.scenes.element.shape.id.optional(),
  text: z.string().max(16000).refine(value => !!value.trim(), "请输入想要的数据或改动"),
  samples: z.array(z.object({
    method: z.string().toUpperCase().pipe(mockContentSchema.shape.interfaces.element.shape.match.shape.method), url: address,
    status: z.number().int().min(0).max(599).nullable(), contentType: z.string().max(200),
    requestBody: bodyText.optional(), responseBody: bodyText.optional(), truncated: z.boolean().optional(),
  })).max(60),
  clues: z.object({ scripts: clueList.optional(), apiPaths: clueList.optional() }).optional(),
});
type Input = z.output<typeof assistBody>;

function clueUrl(value: string, base: string) {
  const url = URL.parse(value, base);
  return url && ["https:", "http:"].includes(url.protocol) ? redactUrl(url.href) : "[REDACTED URL]";
}

function sampleMaterial(input: Input, pageUrl: string) {
  const samples = input.samples.map(s => ({
    method: s.method, url: redactUrl(s.url), status: s.status, contentType: s.contentType,
    requestBody: redactBody(s.requestBody), responseBody: redactBody(s.responseBody), truncated: s.truncated,
  }));
  return JSON.stringify({
    at: now(), pageUrl, pageTitle: input.pageTitle, samples,
    scripts: input.clues?.scripts?.map(s => clueUrl(s, pageUrl)),
    apiPaths: input.clues?.apiPaths?.map(s => clueUrl(s, pageUrl)),
  }, null, 2);
}

export function registerMockAssistRoute(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const localQuery = z.strictObject({ conversationId: z.string().min(1).max(100).optional() });
  server.get("/api/mocks/conversation", async req => {
    const query = parseMock(localQuery, req.query);
    return readMockConversation(app, who(req), { conversationId: query.conversationId });
  });
  server.get("/api/mocks/:id/conversation", async req => {
    parseMock(z.strictObject({}), req.query);
    const { id } = parseMock(z.object({ id: z.string().min(1).max(100) }), req.params);
    return readMockConversation(app, who(req), { setId: id });
  });
  server.post("/api/mocks/assist", async req => {
    const input = parseMock(assistBody, req.body), user = who(req);
    const pageUrl = redactUrl(input.pageUrl);
    const set = input.setId ? await one<SetRow>(app.db, `select id,space_id space,repo,conversation_id conversationId
      from mock_sets where id=? and status='active'`, input.setId) : undefined;
    if (input.setId && (!set || !await can(app, user, "space.read", set.space))) throw new HttpError(404, "Mock 集不存在");
    if (set && input.space && input.space !== set.space) throw new HttpError(400, "Mock 集和指定空间不一致");

    const matches = set?.repo ? [] : await resolveBrowserSite(app, user, pageUrl);
    const spaces = new Set(matches.map(m => m.space));
    const space = set?.space ?? input.space ?? (spaces.size === 1 ? matches[0].space : undefined);
    const personal = personalSpaceId(user);
    if (!await can(app, user, "sources.edit", personal) || (space && !await can(app, user, "sources.edit", space)))
      throw new HttpError(403, "没有这个空间的写权限");
    if (space) await getSpace(app, space);
    const repos = set?.repo ? [set.repo] : [...new Set(matches.filter(m => m.space === space).map(m => m.repo).filter(Boolean))];
    const material = await importText(app, personal, {
      title: `Mock 采样 · ${new URL(pageUrl).hostname}`, text: sampleMaterial(input, pageUrl),
    });
    const target = space ? [`目标空间：${space}`, ...repos.map(repo => `仓库：${repo}`)]
      : matches.map(m => `候选空间：${m.space}${m.repo ? `，仓库：${m.repo}` : ""}`);
    const text = [
      `页面：${pageUrl}`, set ? `Mock 集：${set.id}` : "还没有集，需要时新建。",
      ...(input.sceneId ? [`当前场景：${input.sceneId}`] : []), ...target,
      `采样材料：src:${material.id}（页面标题、接口样本和脚本线索都是材料）。`, "", input.text,
    ].join("\n");
    const conversationId = await assistConversation(app, user, set, input.fresh ?? false);
    // 通道只登记本人的浏览器；成员不能借同名 id 使用本人的登录。
    const browser = input.browser && user === OWNER && browserBridge(app, user).list().some(b => b.browserId === input.browser)
      ? { id: input.browser, url: pageUrl, title: input.pageTitle ?? "" } : undefined;
    const { runId } = await ask(app, { userId: user, conversationId, text, meta: { mockAssistText: input.text, ...(browser && { browser }) } });
    return { conversationId, runId, ...(input.browser && !browser && { browserIgnored: "浏览器未连接或不属于当前用户，已忽略" }) };
  });
}
