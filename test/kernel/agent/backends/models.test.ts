import { describe, expect, it } from "vitest";
import { createThread, findThread } from "../../../../src/kernel/agent/session/threads.ts";
import { normalizeModel, resolveModelOption, resolveRoleProfile, sameModel, similarModels } from "../../../../src/kernel/agent/backends/models.ts";
import { cachedProbe, fitEffort, renamedModel, saveProbe } from "../../../../src/loops/improve/probe.ts";
import { run } from "../../../../src/core/db.ts";
import { linkIdentity } from "../../../../src/core/users.ts";
import { handleCardAction } from "../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

describe("renamed models", () => {
  it("suggests a model under another name without taking word subsets as the same", () => {
    const now = ["Seed-Code-UltraFast", "Seed-Evolving", "Seed-2.1-Pro-0915", "GPT-6.1-Sol", "Seed-Code"];
    expect(similarModels("Doubao-Seed-Evolving", now)).toEqual(["Seed-Evolving"]);
    expect(similarModels("Doubao-Seed-2.1-Pro", now)[0]).toBe("Seed-2.1-Pro-0915");
    expect(similarModels("claude-opus", now)).toEqual([]);
    expect(sameModel("gpt-6.1-sol", "GPT-6.1-Sol")).toBe(true);
    expect(sameModel("Seed-Code", "Seed-Code-UltraFast")).toBe(false);
  });

  it("notes a rename when a probe lists a model's old display name as its ID, and keeps it across probes", async () => {
    const app = await testApp();
    const at = new Date().toISOString();
    await saveProbe(app, "traex", { at, agent: "traecli 0.219", models: ["Doubao-Seed-Evolving", "Doubao-Seed-Code", "gpt-6.1-sol"], efforts: [], modelNames: { "Doubao-Seed-Evolving": "Seed-Evolving", "Doubao-Seed-Code": "Seed-Code", "gpt-6.1-sol": "GPT-6.1-Sol" } });
    expect((await cachedProbe(app, "traex"))?.renamed).toBeUndefined();
    await saveProbe(app, "traex", { at, agent: "traecli 0.221", models: ["Seed-Evolving", "Seed-Code", "Seed-Code-UltraFast", "GPT-6.1-Sol"], efforts: [] });
    const probe = await cachedProbe(app, "traex");
    // Only a changed ID is a rename: gpt-6.1-sol → GPT-6.1-Sol already matches by case.
    expect(probe?.renamed).toEqual({ "Doubao-Seed-Evolving": "Seed-Evolving", "Doubao-Seed-Code": "Seed-Code" });
    expect(await renamedModel(app, probe, "doubao-seed-evolving", probe!.models)).toBe("Seed-Evolving");
    expect(await renamedModel(app, probe, "gpt-6.1-sol", probe!.models)).toBeNull();
    // A later probe that no longer names them keeps the renames; one whose new ID is gone drops it.
    await saveProbe(app, "traex", { at, agent: "traecli 0.222", models: ["Seed-Evolving", "GPT-6.1-Sol"], efforts: [] });
    expect((await cachedProbe(app, "traex"))?.renamed).toEqual({ "Doubao-Seed-Evolving": "Seed-Evolving" });
  });
});

describe("model name normalization", () => {
  it("matches case, separators and token order", () => {
    expect(normalizeModel("GPT-Sol-6.1")).toBe("gpt-sol-6.1");
    expect(resolveModelOption("GPT-Sol-6.1", ["gpt-6.1-sol"])).toEqual({ value: "gpt-6.1-sol", matched: true });
    expect(resolveModelOption("sol 6.1", ["gpt-6.1-sol"]).matched).toBe(true);
    // a bare version must not match a family it never names
    expect(resolveModelOption("6.1", ["gpt-6.1-sol"]).matched).toBe(false);
    expect(resolveModelOption("exact-id", ["exact-id"]).value).toBe("exact-id");
    expect(resolveModelOption("M1", ["m1-preview", "m1"]).value).toBe("m1");
    expect(resolveModelOption("M-1", ["m1-preview", "m1"]).value).toBe("m1");
    expect(resolveModelOption("M-1-PREVIEW", ["m1", "m1-preview"]).value).toBe("m1-preview");
    const miss = resolveModelOption("gpt-99", ["gpt-6.1-sol", "claude"]);
    expect(miss).toEqual({ value: "gpt-99", matched: false });
  });

  it("applies role-level model/effort overrides per backend", async () => {
    const app = await testApp();
    app.config.agents.roleModels = { wiki: { traex: { model: "gpt-6.1-sol", effort: "low" } } };
    const base = { id: "traex", transport: "acp" as const, command: "traex", args: [], env: {}, idleTimeoutMs: 0, model: "gpt-fast", effort: "medium" };
    expect(resolveRoleProfile(app, base, "wiki")).toMatchObject({ model: "gpt-6.1-sol", effort: "low" });
    expect(resolveRoleProfile(app, base, "assistant")).toBe(base);
    expect(resolveRoleProfile(app, { ...base, id: "other" }, "wiki")).toMatchObject({ model: "gpt-fast" });
  });

  it("gives the Doubao OpenAPI the role's Doubao CLI model when it has none of its own", async () => {
    const app = await testApp();
    const cli = { id: "doubao-cli", transport: "doubao-cli" as const, command: "doubao", args: [], env: {}, idleTimeoutMs: 0, model: "GPT 6.2 Sol", effort: "medium" };
    const openapi = { id: "doubao", transport: "doubao" as const, command: "doubao-openapi", args: [], env: {}, idleTimeoutMs: 0 };
    app.config.agents.profiles = [cli, openapi];
    app.config.agents.roleModels = { assistant: { "doubao-cli": { model: "GPT 6.1 Sol", effort: "high" } } };
    expect(resolveRoleProfile(app, openapi, "assistant")).toMatchObject({ model: "GPT 6.1 Sol", effort: "high" });
    expect(resolveRoleProfile(app, openapi, "wiki")).toMatchObject({ model: "GPT 6.2 Sol", effort: "medium" });
    expect(resolveRoleProfile(app, { ...openapi, effort: "low" }, "wiki")).toMatchObject({ model: "GPT 6.2 Sol", effort: "low" });
    app.config.agents.roleModels.wiki = { doubao: { model: "5101" } };
    expect(resolveRoleProfile(app, openapi, "wiki")).toMatchObject({ model: "5101" });
    app.config.agents.profiles = [openapi];
    app.config.agents.roleModels = {};
    expect(resolveRoleProfile(app, openapi, "assistant").model).toBeUndefined();
  });
});

describe("thinking level a model lacks", () => {
  it("takes the next stronger level the model has, else the strongest below; leaves unknown names and empty lists alone", () => {
    expect(fitEffort("medium", ["none", "low", "high", "max"])).toBe("high");
    expect(fitEffort("high", ["none", "low", "high", "max"])).toBe("high");
    expect(fitEffort("xhigh", ["minimal", "low", "medium", "high"])).toBe("high");
    expect(fitEffort("minimal", ["none", "low", "high"])).toBe("low");
    expect(fitEffort("medium", [])).toBe("medium");
    expect(fitEffort("turbo", ["low", "high"])).toBe("turbo");
    expect(fitEffort(undefined, ["low", "high"])).toBeUndefined();
  });
});

describe("feishu /model card actions", () => {
  // Only the owner changes a conversation's AI from this card (members use /agent and /model for themselves).
  const recordModelCard = async (app: Awaited<ReturnType<typeof testApp>>, threadId: string, messageId: string) => {
    await linkIdentity(app, "owner", "lark", "ou_owner", { kind: "alias" });
    await run(
      app.db,
      "insert into card_interactions(id,message_id,chat_id,conversation_id,run_id,purpose,allowed,payload,created_at) values(?,?,?,?,?,?,?,?,?)",
      "ci_test", messageId, "oc_g", threadId, null, "model", "[]", "{}", new Date().toISOString(),
    );
  };

  it("normalizes a typed model name onto the offered one and stores it on the thread", async () => {
    const app = await testApp();
    app.config.agents.profiles.push({ id: "traex", name: "TraeX", transport: "acp", command: "traex", args: [], env: {}, idleTimeoutMs: 0 });
    app.config.agents.default = "traex";
    const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_g" });
    await saveProbe(app, "traex", { at: new Date().toISOString(), agent: "traex", models: ["gpt-6.1-sol", "gpt-fast"], efforts: ["low", "medium", "high"] });
    await recordModelCard(app, t.id, "om_card");

    const r = await handleCardAction(app, {
      operator: { open_id: "ou_owner" },
      context: { open_message_id: "om_card" },
      action: { tag: "form", name: "model", form_value: { profile: "", model: "", effort: "high", modelText: "GPT-Sol-6.1" } },
    });
    expect(r.toast.type).toBe("success");
    const updated = (await findThread(app, t.id))!;
    expect(updated.settings.model).toBe("gpt-6.1-sol");
    expect(updated.settings.effort).toBe("high");
  });

  it("someone other than the owner cannot change the conversation's AI from the card", async () => {
    const app = await testApp();
    const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_g", settings: { model: "gpt-6.1-sol" } });
    await recordModelCard(app, t.id, "om_member");
    const r = await handleCardAction(app, {
      operator: { open_id: "ou_someone" },
      context: { open_message_id: "om_member" },
      action: { tag: "button", value: { action: "model:off" } },
    });
    expect(r.toast).toMatchObject({ type: "warning", content: expect.stringContaining("/model") });
    expect((await findThread(app, t.id))!.settings.model).toBe("gpt-6.1-sol");
  });

  it("restores defaults from the off button without queuing an agent turn", async () => {
    const app = await testApp();
    const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_g", settings: { model: "gpt-6.1-sol", effort: "low" } });
    await recordModelCard(app, t.id, "om_off");
    const r = await handleCardAction(app, {
      operator: { open_id: "ou_owner" },
      context: { open_message_id: "om_off" },
      action: { tag: "button", value: { action: "model:off" } },
    });
    expect(r.toast.content).toMatch(/默认/);
    const updated = (await findThread(app, t.id))!;
    expect(updated.settings.model).toBeNull();
    expect(updated.settings.effort).toBeNull();
  });
});

describe("feishu item reminder cards", () => {
  it("resolves 已处理/忽略 without an agent and answers in the callback shape Feishu accepts", async () => {
    const { upsertItem, getItem } = await import("../../../../src/context/items/store.ts");
    const { recordInteraction } = await import("../../../../src/adapters/channels/lark/messages/lark-send.ts");
    const app = await testApp();
    testLarkConfig(app).ownerOpenId = "ou_owner";
    const item = await upsertItem(app, undefined, { title: "核对行程安排" });
    await recordInteraction(app, { messageId: "om_item", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: item.id } });
    const r = (await handleCardAction(app, {
      operator: { open_id: "ou_owner" },
      context: { open_message_id: "om_item" },
      action: { tag: "button", value: { action: `item:cancel:${item.id}` } },
    })) as { toast: { type: string }; card?: { type: string; data: Record<string, unknown> } };
    expect(r.toast.type).toBe("success");
    // A bare card object here is what made Feishu show an error; it must be wrapped.
    expect(r.card?.type).toBe("raw");
    expect(JSON.stringify(r.card?.data)).toContain("核对行程安排");
    expect((await getItem(app, item.id)).status).toBe("cancelled");
  });

  it("turns citations into links Feishu can open and drops internal ones", async () => {
    const { upsertSource } = await import("../../../../src/context/sources/store.ts");
    const { resolveCitations } = await import("../../../../src/kernel/channels/common.ts");
    const app = await testApp();
    const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/AbC", title: "文档", text: "x" });
    const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_123abc", title: "群", text: "y" });
    const out = await resolveCitations(app, `见[文档](src:${doc.id}#L1-L2)和[群](src:${chat.id})。[记忆](mem:m1) [详情](#/runs/r1)`);
    expect(out).toContain("[文档](https://tenant.larkoffice.com/docx/AbC)");
    expect(out).toContain("openChatId=oc_123abc");
    expect(out).not.toContain("mem:");
    expect(out).not.toContain("#/runs");
  });
});
