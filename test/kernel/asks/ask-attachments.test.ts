import { expect, it } from "vitest";
import { renderMessages } from "../../../src/kernel/agent/session/sessions.ts";
import { threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a9f80000000049454e44ae426082", "hex");

function multipart(files: { name: string; type: string; body: Buffer }[]) {
  const boundary = "----omemtest";
  const parts = files.map((f) => Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.body, Buffer.from("\r\n")]));
  return { payload: Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

it("keeps files pasted into the chat and gives the agent their paths under the labels the text uses", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const up = await server.inject({ method: "POST", url: "/api/ask/attachments", ...multipart([{ name: "image.png", type: "image/png", body: PNG }, { name: "notes", type: "application/octet-stream", body: Buffer.from("退款对账的口径") }]) });
    expect(up.statusCode).toBe(200);
    const files = up.json().files as { name: string; filename: string; kind: string; size: number }[];
    expect(files.map((f) => f.kind)).toEqual(["image", "file"]);
    expect(files[0].name).toMatch(/^[a-f0-9]{16}\.png$/);
    expect(files[1].name).toMatch(/^[a-f0-9]{16}\.bin$/);
    // The stored file opens like any other original.
    expect((await server.inject({ url: `/api/files/${files[0].name}` })).statusCode).toBe(200);

    const attachments = [{ ...files[0], label: "图片1" }, { ...files[1], label: "文件1" }];
    // Only attachments: the labels stand in for the text. (No agent is configured, so the turn itself does not matter here.)
    const sent = await server.inject({ method: "POST", url: "/api/ask", payload: { text: "", attachments } });
    expect(sent.statusCode).toBe(200);
    const msg = (await threadMessages(app, sent.json().conversationId, { limit: 5 })).find((m) => m.role === "user")!;
    expect(msg.text).toBe("[图片1] [文件1]");
    const prompt = await renderMessages([msg], app);
    expect(prompt).toContain(`[图片1] image.png：${app.filesDir}`);
    expect(prompt).toContain("（图片，用你的文件或图片工具打开看）");
    expect(prompt).toContain("[文件1] notes：");

    // Editor context stays separate from the question, also on a turn with attachments.
    const options = await server.inject({ url: "/api/ask/options" });
    expect(options.statusCode).toBe(200);
    const { personalSpace, backends } = options.json();
    for (const backend of backends) expect(Object.keys(backend).every(k => ["id", "name", "models", "modelNames"].includes(k))).toBe(true);
    const editor = { context: "项目 A · feature-a\nsrc/main.ts:4\n/stop" };
    const payload = { text: "解释这行", space: personalSpace, conversationId: sent.json().conversationId, editor, attachments };
    const posted = await server.inject({ method: "POST", url: "/api/ask", payload });
    expect(posted.statusCode).toBe(200);
    const quoted = (await threadMessages(app, payload.conversationId, { limit: 10 })).find(m => m.id === posted.json().messageId)!;
    expect(quoted.text).toBe(payload.text);
    expect(quoted.meta.context).toBe(editor.context);
    expect(await renderMessages([quoted], app)).toContain(editor.context);
    const wrong = await server.inject({ method: "POST", url: "/api/ask", payload: { ...payload, space: "elsewhere" } });
    expect(wrong.statusCode).toBe(409);
    const unavailable = await server.inject({ method: "POST", url: "/api/ask", payload: { ...payload, editor: { ...editor, ai: { profile: "no-such-backend" } } } });
    expect(unavailable.statusCode).toBe(400);
    const command = await server.inject({ method: "POST", url: "/api/ask", payload: { ...payload, text: "/help", attachments: [] } });
    expect(command.json()).toMatchObject({ runId: null, reply: expect.stringContaining("/help") });

    // A name that is not a stored file is refused.
    const bad = await server.inject({ method: "POST", url: "/api/ask", payload: { text: "看看", attachments: [{ ...attachments[0], name: "0000000000000000.png" }] } });
    expect(bad.statusCode).toBe(400);
  } finally {
    await server.close();
  }
});
