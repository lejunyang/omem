import { normalizeMockScriptResult, type MockScriptInput, type MockScriptOutput } from "../../shared/mock/mock-script";

interface MockScriptRunResponse {
  ok: boolean;
  result?: MockScriptOutput;
  error?: string;
}
const MOCK_OFFSCREEN_URL = "mock-offscreen.html";
let creatingOffscreenDocument: Promise<void> | null = null;

export async function runMockScript(rule: { script: string }, input: MockScriptInput): Promise<MockScriptOutput> {
  await ensureMockOffscreenDocument();

  const response = (await chrome.runtime.sendMessage({
    type: "omem-mock:run-script",
    id: crypto.randomUUID(),
    script: rule.script,
    input
  })) as MockScriptRunResponse | undefined;

  if (!response?.ok) {
    throw new Error(response?.error ?? "Mock script failed.");
  }

  return normalizeMockScriptResult(response.result, {
    status: input.response.status,
    headers: input.response.headers,
    body: input.response.body
  });
}

async function ensureMockOffscreenDocument(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) {
    return;
  }

  creatingOffscreenDocument ??= chrome.offscreen
    .createDocument({
      url: MOCK_OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.IFRAME_SCRIPTING],
      justification: "Run omem mock scripts in an isolated sandbox iframe."
    })
    .finally(() => {
      creatingOffscreenDocument = null;
    });

  await creatingOffscreenDocument;
}
