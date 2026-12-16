// Prints `claude -p --output-format stream-json` lines for a turn with thinking, one tool call and its result.
const lines = [
  { type: "system", subtype: "init", session_id: "c-1" },
  { type: "assistant", message: { content: [{ type: "thinking", thinking: "先看文件" }, { type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "a.ts" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "…", is_error: false }] } },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_2", name: "Bash", input: { command: "false" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_2", content: "exit 1", is_error: true }] } },
  { type: "assistant", message: { content: [{ type: "text", text: "ok" }] } },
  { type: "result", subtype: "success", is_error: false, result: "ok", session_id: "c-1", usage: { input_tokens: 2, cache_creation_input_tokens: 12422, cache_read_input_tokens: 11456, output_tokens: 4 } },
];
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { if (process.env.FAKE_MODE === "echo") prompt += chunk; });
process.stdin.on("end", () => {
  if (process.env.FAKE_MODE === "echo") {
    const resume = process.argv.indexOf("--resume");
    const session = resume >= 0 ? process.argv[resume + 1] : "c-1";
    const text = JSON.stringify({ prompt, session, resumed: resume >= 0 });
    console.log(JSON.stringify({ type: "assistant", session_id: session, message: { content: [{ type: "text", text }] } }));
  } else for (const line of lines) console.log(JSON.stringify(line));
});
