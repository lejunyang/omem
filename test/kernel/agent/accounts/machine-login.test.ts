import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkFailure } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { cancelMachineLogin, checkMachineLogin, machineLogin, machineLoginUser, sendMachineLoginInput, startMachineLogin } from "../../../../src/kernel/agent/accounts/machine-login.ts";
import { runAccount } from "../../../../src/kernel/agent/accounts/run-account.ts";
import { run } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

// A CLI whose login prints a link, asks for the code from the authorization page, and keeps it; its status
// answers 0 once a code was kept. Declared the way the catalog declares a backend's account.
const dir = mkdtempSync(join(tmpdir(), "omem-machine-login-"));
const marker = join(dir, "logged-in");
const script = join(dir, "fake-cli.mjs");
writeFileSync(script, `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(marker)};
if (process.argv[2] === "status") {
  if (existsSync(marker)) { console.log("Logged in as " + readFileSync(marker, "utf8")); process.exit(0); }
  console.log("Not logged in"); process.exit(1);
}
console.log("Opening browser to sign in…");
console.log("If the browser didn't open, visit: https://auth.example.test/authorize?code=true&state=abc");
process.stdout.write("Paste code here if prompted > ");
process.stdin.setEncoding("utf8");
let got = "";
process.stdin.on("data", (d) => { got += d; if (got.includes("\\n")) { writeFileSync(marker, got.trim() === "good-code" ? "someone@example.test" : ""); process.exit(got.trim() === "good-code" ? 0 : 1); } });
`);
app.config.agents.profiles = [...app.config.agents.profiles, {
  id: "fakeagent", name: "Fake (ACP)", transport: "acp", command: "fake-agent-acp", args: [], env: {}, idleTimeoutMs: 600_000,
  account: { cli: process.execPath, env: {}, owns: [], login: { args: [script, "login"], url: "https://[^\\s\"'<>]+", input: "Paste code", timeoutMs: 60_000 }, status: { args: [script, "status"], user: "as (\\S+)" } },
} as any];

// A device-code login with no status command (as Copilot's): it prints the page and a code, then ends by itself.
const device = join(dir, "device-cli.mjs");
writeFileSync(device, `console.log("To authenticate, visit https://github.example.test/login/device and enter code ABCD-1234"); console.log("Waiting for authorization..."); setTimeout(() => process.exit(0), 800);`);
app.config.agents.profiles = [...app.config.agents.profiles, {
  id: "devicecli", name: "Device (ACP)", transport: "acp", command: "device-cli-acp", args: [], env: {}, idleTimeoutMs: 600_000,
  account: { cli: process.execPath, env: {}, owns: [], login: { args: [device], url: "https://[^\\s\"'<>]+", code: "\\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\\b" } },
} as any];

// A login that went through, but whose check fails until the account is verified on a page (as Antigravity's
// eligibility check): the status command answers JSON with the message and the link, exit 1.
const verify = join(dir, "verify-cli.mjs");
const verifyMarker = join(dir, "verified");
writeFileSync(verify, `
import { existsSync } from "node:fs";
if (existsSync(${JSON.stringify(verifyMarker)})) { console.log(JSON.stringify({ status: "OK", error: "" })); process.exit(0); }
const error = "Eligibility check failed: verify your account to continue.\\n\\nPlease verify your account in your browser to continue:\\nhttps://accounts.example.test/verify?plt=abc&continue=https://example.test/ok";
console.error("error: " + error);
console.log(JSON.stringify({ status: "ERROR", response: "", error, usage: { total_tokens: 0 } }));
process.exit(1);
`);
app.config.agents.profiles = [...app.config.agents.profiles, {
  id: "verifycli", name: "Verify (ACP)", transport: "acp", command: "verify-cli-acp", args: [], env: {}, idleTimeoutMs: 600_000,
  account: { cli: process.execPath, env: {}, owns: [], login: { args: [verify, "login"], url: "https://[^\\s\"'<>]+" }, status: { args: [verify, "status"] } },
} as any];

describe("a check that wants a link opened first", () => {
  it("takes the message from a JSON reply and keeps the link apart, whole", () => {
    const out = 'error: x\n{"status":"ERROR","error":"Not eligible. Verify:\\nhttps://a.example.test/v?x=1\\u0026y=2","usage":{}}';
    expect(checkFailure(out, 1)).toEqual({ error: "Not eligible. Verify:", verifyUrl: "https://a.example.test/v?x=1&y=2" });
    expect(checkFailure("Not logged in", 1)).toEqual({ error: "Not logged in" });
    expect(checkFailure("", 2)).toEqual({ error: "退出码 2" });
  });

  it("shows the link on the machine login until the check passes", async () => {
    const m = await checkMachineLogin(app, "verifycli");
    expect(m).toMatchObject({ state: "none", verifyUrl: "https://accounts.example.test/verify?plt=abc&continue=https://example.test/ok" });
    expect(m.error).toMatch(/^Eligibility check failed: verify your account/);
    writeFileSync(verifyMarker, "1");
    const after = await checkMachineLogin(app, "verifycli");
    expect(after.state).toBe("logged-in");
    expect(after.verifyUrl).toBeUndefined();
  }, 30_000);
});

describe("this machine's own login from settings", () => {
  it("takes a clean exit of a login without a status command as logged in", async () => {
    expect(machineLogin(app, "devicecli")).toMatchObject({ canLogin: true, canCheck: false, state: "unknown" });
    const started = await startMachineLogin(app, "devicecli");
    expect(started.pending).toMatchObject({ url: "https://github.example.test/login/device", code: "ABCD-1234", input: false });
    for (let i = 0; i < 60 && machineLogin(app, "devicecli").pending; i++) await new Promise((r) => setTimeout(r, 100));
    expect(machineLogin(app, "devicecli")).toMatchObject({ state: "logged-in", pending: null });
  }, 30_000);

  it("checks, shows the link, takes the pasted code and checks again", async () => {
    expect(machineLogin(app, "fakeagent")).toMatchObject({ canLogin: true, canCheck: true, state: "unknown", pending: null });
    expect(await checkMachineLogin(app, "fakeagent")).toMatchObject({ state: "none" });

    const started = await startMachineLogin(app, "fakeagent");
    expect(started.pending).toMatchObject({ url: "https://auth.example.test/authorize?code=true&state=abc", input: true });
    // Pressing again shows the same login instead of starting a second one.
    expect((await startMachineLogin(app, "fakeagent")).pending?.startedAt).toBe(started.pending!.startedAt);
    expect(() => sendMachineLoginInput(app, "fakeagent", "two\nlines")).toThrow(/一行/);

    sendMachineLoginInput(app, "fakeagent", "  good-code ");
    for (let i = 0; i < 100 && (machineLogin(app, "fakeagent").pending || machineLogin(app, "fakeagent").state !== "logged-in"); i++) await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("someone@example.test");
    expect(machineLogin(app, "fakeagent")).toMatchObject({ state: "logged-in", user: "someone@example.test", pending: null });
    // A run on this login records whose account it was; the name outlives a restart (kept in kv).
    const p = app.config.agents.profiles.find((x) => x.id === "fakeagent")!;
    expect(await runAccount(app, p, "owner")).toEqual({ holder: "owner", login: "someone@example.test" });
    expect(await runAccount(app, p, "ann")).toMatchObject({ holder: "owner", borrowed: true });
    expect(await runAccount(app, { ...p, keyRef: "k" }, "owner")).toEqual({ holder: "owner", key: true });
    expect(await runAccount(app, { ...p, peer: { id: "laptop", agent: "codex" } }, "owner")).toBeUndefined();
    expect(await machineLoginUser(app, "fakeagent")).toBe("someone@example.test");
    await run(app.db, "delete from kv where key = 'machine_login_user:fakeagent'");
    expect(await checkMachineLogin(app, "fakeagent")).toMatchObject({ user: "someone@example.test" });
    expect(await machineLoginUser(app, "fakeagent")).toBe("someone@example.test");
  }, 30_000);

  it("cancels a login that is waiting, and refuses a backend the catalog has no login for", async () => {
    await startMachineLogin(app, "fakeagent");
    expect(cancelMachineLogin(app, "fakeagent").pending).toBeNull();
    expect(() => sendMachineLoginInput(app, "fakeagent", "x")).toThrow(/没有在等授权码/);
    expect(() => machineLogin(app, "cursor")).toThrow(/没有声明怎么登录/);
  }, 30_000);
});
