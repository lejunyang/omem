import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { gitCredential } from "../../../../src/app/cli/remote-client.ts";

it("returns only the current run ticket on get and never stores or erases credentials", () => {
  expect(gitCredential("get", { OMEM_RUN_TICKET: "oct_test-ticket", OMEM_TOKEN: "unused" })).toBe("username=omem\npassword=oct_test-ticket\n\n");
  expect(gitCredential("get", { OMEM_TOKEN: "unused" })).toBe("");
  expect(gitCredential("store", { OMEM_RUN_TICKET: "oct_test-ticket" })).toBe("");
  expect(gitCredential("erase", { OMEM_RUN_TICKET: "oct_test-ticket" })).toBe("");
});

it.each(["src/cli.ts", "packages/cli/src/main.ts"])("implements the Git helper protocol through %s", entry => {
  const call = (action: string) => execFileSync(process.execPath, [entry, "git-credential", action], { encoding: "utf8", windowsHide: true,
    env: { ...process.env, OMEM_RUN_TICKET: "oct_test-ticket" }, input: "protocol=https\nhost=omem.example.com\npath=api/runs/test/git\n\n" });
  expect(call("get")).toBe("username=omem\npassword=oct_test-ticket\n\n");
  expect(call("store")).toBe("");
  expect(call("erase")).toBe("");
});
