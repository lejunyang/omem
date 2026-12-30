import { expect, it } from "vitest";
import { normalizeSandbox, ownMounts, ownSandboxEnv } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { bwrapArgs } from "../../../../src/kernel/agent/sandbox/sandbox.ts";

it("normalizes grants and rejects ancestors, private data and system roots", () => {
  const dirs = (...writable: string[]) => normalizeSandbox({ mode: "prefer", writable, hidden: [] }, "/home/me", "/store/data", p => p);
  expect(dirs("~/src/a/..", "/home/me/src").writable).toEqual(["/home/me/src"]);
  for (const p of ["/", "~", "/home", "/store", "/store/data", "/store/data/secrets", "/tmp", "/etc", "/proc/self", "relative"])
    expect(() => dirs(p)).toThrow();
});

it.skipIf(process.platform === "win32")("mounts only the assigned workspace, private snapshot, state and artifacts", () => {
  const box = { data: "/data", home: "/home/me", state: ["/home/me/.cache"], writable: [], hidden: ["/home/me/private"], runtime: ["/data/bin"], secretEnv: [], readOnly: true, snapshot: "/data/runs/r/snap", artifactDir: "/data/inbox/r" };
  const cwd = "/data/runs/r/snap";
  const plan = ownMounts(box, cwd, { ro: ["/work"], rw: [] }, "/data/inbox/r");
  expect(plan.rw).toEqual(["/home/me/.cache", "/data/inbox/r", cwd]);
  expect(plan.ro).toEqual(["/work", "/data/bin"]);
  const { args } = bwrapArgs({ ...plan, cwd, command: "node", args: [] });
  expect(args).toContain("/home/me/private");
  expect(args).not.toContain("--unshare-net");
  expect(ownMounts({ ...box, writable: ["/work/child"] }, "/work").rw).not.toContain("/work/child");
  expect(ownMounts({ ...box, readOnly: false }, "/work").rw).toContain("/work");
  expect(ownMounts(box, cwd, undefined, "/data/inbox/other").rw).not.toContain("/data/inbox/other");
});

it.skipIf(process.platform === "win32")("makes what Git ignores writable inside a read-only worktree, never HOME, the data folder or a hidden one", () => {
  const box = { data: "/data", home: "/home/me", state: [], writable: [], hidden: ["/home/me/private"], runtime: [], secretEnv: [], readOnly: true, snapshot: "/data/runs/r/snap" };
  const ignored = ["/data/workspaces/shop/1/dist", "/home/me/src/shop/node_modules", "/home/me/private/cache", "/home", "/data", "/"];
  const plan = ownMounts(box, "/data/runs/r/snap", { ro: ["/data/workspaces/shop/1"], rw: [], ignored });
  expect(plan.ro).toContain("/data/workspaces/shop/1");
  expect(plan.rw).toEqual(expect.arrayContaining(["/data/workspaces/shop/1/dist", "/home/me/src/shop/node_modules"]));
  for (const p of ["/home/me/private/cache", "/home", "/data", "/"]) expect(plan.rw).not.toContain(p);
  // A folder the run asks to write inside the read-only tree is still refused.
  expect(ownMounts({ ...box, writable: ["/data/workspaces/shop/1/src"] }, "/data/runs/r/snap", { ro: ["/data/workspaces/shop/1"], rw: [] }).rw).not.toContain("/data/workspaces/shop/1/src");
});

it.skipIf(process.platform === "win32")("Git 忽略的目录和链接目标不能覆盖只读授权，也不能挂回整个只读工作树", () => {
  const repo = "/projects/repo", cache = repo + "/dist", build = repo + "/pkg/build", output = repo + "/output";
  const grantRo = [cache, repo + "/pkg", "/shared/deps", output + "/reference"];
  const box = { data: "/data", home: "/home/me", state: [], writable: [], hidden: [], runtime: [], secretEnv: [], readOnly: true, grantRo };
  const ignored = [repo, "/projects", cache, build, "/shared/deps/cache", "/shared/other", output];
  const plan = ownMounts(box, repo, { ro: [repo], rw: [], ignored });
  expect(plan.rw).toEqual(["/shared/other", output]);
  expect(plan.work.rw).toEqual([output]);
  expect(plan.ro).toEqual(expect.arrayContaining([repo, ...grantRo]));
  expect(plan.work.ro).toContain(output + "/reference");
});

it("reserves the temporary root and keeps its explicit child mounts", () => {
  const box = { data: "/data", home: "/home/me", state: [], writable: ["/tmp/cache"], hidden: [], runtime: [], secretEnv: [], readOnly: true };
  const plan = ownMounts(box, "/tmp", { ro: ["/tmp", "/tmp/input"], rw: ["/tmp"] });
  expect(plan.hide).toContain("/tmp");
  expect(plan.ro).toEqual(["/tmp/input"]);
  expect(plan.rw).toEqual(["/tmp/cache"]);
});

it("retains login variables and replaces service credentials with turn-scoped access", () => {
  const env = ownSandboxEnv({ OPENAI_API_KEY: "login", OMEM_SERVICE_TOKEN: "service", CHAT_SECRET: "service", OMEM_TOKEN: "stale" }, { OMEM_TOKEN: "turn" }, ["CHAT_SECRET"]);
  expect(env).toEqual({ OPENAI_API_KEY: "login", TMPDIR: "/tmp", OMEM_TOKEN: "turn" });
  // A keyed backend's key as the launch set it is kept; the service's own copy is not.
  expect(ownSandboxEnv({ OMEM_AI_KEY: "service" }, {}, [])).toEqual({ TMPDIR: "/tmp" });
  expect(ownSandboxEnv({ OMEM_AI_KEY: "service" }, { OMEM_AI_KEY: "relay-token", OMEM_AI_BASE_URL: "https://ark.example.com" }, [])).toEqual({ TMPDIR: "/tmp", OMEM_AI_KEY: "relay-token", OMEM_AI_BASE_URL: "https://ark.example.com" });
});

it("只读视图按最终挂载留位置，包括命令垫片、独立绑定和链接，启动参数里的路径不算", () => {
  const { args } = bwrapArgs({
    hide: ["/data"], ro: ["/data/bin"], rw: ["/data/work"], cwd: "/data/work", command: "/bin/sh", args: ["--tmpfs", "/data/ignored"],
    commandMounts: [["--tmpfs", "/data/node_modules/sample"], ["--ro-bind", "/gate/sample", "/data/tools/sample"],
      ["--ro-bind", "/usr/bin/node", "/tmp/.omem-programs/node"], ["--symlink", "../bin/tool", "/data/tools/link"]],
    binds: [{ source: "/data/source", path: "/data/dest" }],
    dataView: { path: "/data", source(paths, links) {
      expect(paths.sort()).toEqual(["/data/bin", "/data/dest", "/data/node_modules/sample", "/data/tools/sample", "/data/work"]);
      expect(links).toEqual([{ path: "/data/tools/link", target: "../bin/tool" }]);
      return "/view";
    } },
  });
  expect(args.join(" ")).toContain("--ro-bind /view /data");
});

it.skipIf(process.platform === "win32")("also mounts the private /tmp's folder at its own path, where mountinfo names it", () => {
  const box = { data: "/data", home: "/home/me", state: [], writable: [], hidden: [], runtime: [], secretEnv: [], readOnly: true };
  const plan = ownMounts(box, "/work", { ro: ["/work"], rw: [] });
  const pairs = (args: string[]) => args.flatMap((a, i) => a === "--bind" ? [[args[i + 1], args[i + 2]].join(" -> ")] : []);
  const tmp = "/data/sandbox/tmp/abc/files";
  const { args } = bwrapArgs({ ...plan, privateTmp: tmp, cwd: "/work", command: "node", args: [] });
  expect(pairs(args)).toEqual(expect.arrayContaining([`${tmp} -> /tmp`, `${tmp} -> ${tmp}`]));
  // The alias goes on top of the hidden data folder.
  expect(args.lastIndexOf(tmp)).toBeGreaterThan(args.indexOf("/data"));
  const under = bwrapArgs({ ...plan, privateTmp: "/tmp/omem-test/files", cwd: "/work", command: "node", args: [] }).args;
  expect(pairs(under)).toEqual(expect.arrayContaining(["/tmp/omem-test/files -> /tmp"]));
  expect(pairs(under)).not.toContain("/tmp/omem-test/files -> /tmp/omem-test/files");
});
