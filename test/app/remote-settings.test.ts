import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clientPath, readClient, resolveRemote, writeClient } from "../../src/app/cli/remote-client.ts";
import { addRemoteCommands } from "../../src/app/cli/remote-commands.ts";

async function cli(...args: string[]) {
  const program = new Command().exitOverride();
  addRemoteCommands(program);
  await program.parseAsync(args, { from: "user" });
}

const first = "https://omem.a.example.com";
const second = "https://omem.b.example.com";

async function approveLogin(url: string, ...args: string[]) {
  vi.useFakeTimers();
  vi.mocked(fetch)
    .mockResolvedValueOnce(Response.json({ code: "ABCD-2345", secret: "test", url, expiresAt: new Date(Date.now() + 60_000) }))
    .mockResolvedValueOnce(Response.json({ status: "done", user: { id: "test", name: "小林" }, token: "new" }));
  const login = cli("login", "--no-browser", ...args);
  await vi.advanceTimersByTimeAsync(2_000);
  await login;
  expect(fetch).toHaveBeenCalledWith(url + "/api/auth/cli/start", expect.anything());
}

beforeEach(() => {
  vi.stubEnv("OMEM_HOME", mkdtempSync(join(tmpdir(), "omem-remotes-")));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("不应发请求")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([["--token", "example"], ["--auth-cmd", "print-token"]])("keeps %s for the same address only", async (flag, value) => {
  await cli("remote", "add", "work", first, flag, value);
  const saved = resolveRemote({}, {})!.credential;
  expect(saved).toBeTruthy();
  await cli("remote", "add", "work", first + "/");
  expect(resolveRemote({}, {})!.credential).toEqual(saved);
  await cli("remote", "add", "work", second);
  expect(resolveRemote({}, {})).toMatchObject({ name: "work", url: second, credential: null });
  await cli("remote", "add", "work", first, "--token", "replacement");
  expect(readClient().remotes.work).toEqual({ url: first, token: "replacement" });
});

it("does not log in to the default server when the requested name is missing", async () => {
  await cli("remote", "add", "work", first);
  await expect(cli("login", "--remote", "wrok", "--no-browser")).rejects.toThrow(/wrok/);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps two logins with the same host prefix separate, including the default", async () => {
  await cli("remote", "add", "omem", first, "--token", "old");
  await approveLogin(second, second);
  expect(readClient().remotes.omem).toEqual({ url: first, token: "old" });
  expect(resolveRemote({}, {})!.url).toBe(first);
  expect(resolveRemote({ url: second }, {})!.credential).toEqual({ kind: "token", value: "new" });
});

it("refreshes the default entry even when another name uses the same address", async () => {
  writeClient({ default: "work", remotes: { other: { url: first, token: "other" }, work: { url: first } } });
  await approveLogin(first);
  expect(readClient().remotes).toEqual({ other: { url: first, token: "other" }, work: { url: first, token: "new" } });
});

it("does not replace a saved login with a malformed address or fall back for an empty option", async () => {
  await cli("remote", "add", "work", first, "--token", "example");
  for (const address of ["https://not a host", first + "/#/wiki", first + "?query=1", "https://user:example@a.example.com"]) {
    await expect(cli("remote", "add", "work", address)).rejects.toThrow(/地址/);
  }
  expect(readClient().remotes.work).toEqual({ url: first, token: "example" });
  expect(() => resolveRemote({ url: "" }, {})).toThrow(/地址/);
  expect(() => resolveRemote({ remote: "" }, {})).toThrow(/地址/);
  expect(resolveRemote({}, { OMEM_URL: "", OMEM_TOKEN: "ot_example" })!.url).toBe("http://127.0.0.1:4317");
});

it("can repair an old invalid address without affecting other entries", async () => {
  writeClient({ remotes: { work: { url: first + "/#/wiki", token: "example" }, other: { url: second } } });
  expect(resolveRemote({ url: second }, {})!.name).toBe("other");
  await cli("remote", "add", "work", first);
  expect(readClient().remotes.work).toEqual({ url: first });
});

it.each(["{", '{"remotes":[]}', '{"remotes":{"work":null}}'])("does not replace a damaged client file or silently select the local library", async (data) => {
  writeFileSync(clientPath(), data);
  await expect(cli("remote", "add", "work", first)).rejects.toThrow(/client.json/);
  expect(readFileSync(clientPath(), "utf8")).toBe(data);
  expect(() => resolveRemote({}, {})).toThrow(/client.json/);
});
