/**
 * Who may open an attachment or an artifact is asked when it is opened (docs/v2/kernel/sandbox-everyday.md).
 *
 * A run's read-only view of the data directory (scripts/sandbox-view.py) does not open the database. It asks omem
 * here, as the person the run is for, each time a file comes up that it has no recent answer for. Nothing is listed
 * before a run starts, so a large library neither slows a start nor makes it fail, and a grant that is taken back
 * holds for runs already going.
 *
 * The socket is in a private folder under /tmp, which no sandbox sees. Its name stays the same over a restart: the
 * view of a run that lives on (host/hosted.ts) finds the next omem there.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, renameSync, rmdirSync, rmSync, utimesSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { apart, dbRead } from "../../../core/db.ts";
import { listSpaces } from "../../../core/spaces.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { recordIncident } from "../../base/diagnostics/incidents.ts";
import { spacesWithCapability } from "../../identity/capabilities.ts";
import { runAudience } from "../../identity/permissions.ts";
import { restrictedSourceFilter } from "../../identity/visibility.ts";
import { extensions } from "../../modules/extension-points.ts";
import { privateHostRoot } from "../host/hosted.ts";
import { mayReadArtifact, mayReadFile, type AssetFolder, type SandboxAssets, type SandboxScope } from "./sandbox-assets.ts";

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    sandboxAssets: (app: App, scope: SandboxScope, folder: AssetFolder) => Promise<SandboxAssets>;
  }
}

/** The spaces a person reads; null: all of them (the owner). */
export async function readableSpaces(app: App, user: string) {
  const allowed = await accessibleSpaces(app, user);
  return allowed && (await listSpaces(app)).map(s => s.id).filter(id => allowed.includes(id)).sort();
}

async function sandboxScope(app: App, user: string): Promise<SandboxScope> {
  const spaces = await readableSpaces(app, user);
  if (!spaces) return null;
  const readable = await spacesWithCapability(app, user, "sources.view");
  return {
    spaces, viewer: await runAudience(app, user), restricted: await restrictedSourceFilter(app, user),
    readable: readable ? spaces.filter(s => readable.includes(s)) : spaces,
  };
}

const user = z.string().min(1).max(200), name = z.string().min(1).max(300);
const accessQuestion = z.union([
  z.object({ user, file: name }).strict(),
  z.object({ user, artifact: name }).strict(),
  z.object({ user, list: z.enum(["files", "artifacts"]) }).strict(),
]);
export type AccessQuestion = z.infer<typeof accessQuestion>;

/** One file or artifact: whether it may be opened. A folder (`ls`): all that may be, from the read process. */
export async function answerAccess(app: App, q: AccessQuestion) {
  const scope = await sandboxScope(app, q.user);
  if ("file" in q) return { allowed: await mayReadFile(app.db, scope, q.file) };
  if ("artifact" in q) return mayReadArtifact(app.db, app.home, scope, q.artifact);
  const list = extensions("sandboxAssets")[0];
  if (!list) throw new Error("沙箱的只读查询未注册");
  return list(app, scope, q.list);
}

/** One question to a connection. No answer at all tells the view that omem is going down, and it asks the next one. */
function serve(app: App, socket: Socket) {
  let text = "";
  socket.setEncoding("utf8");
  socket.setTimeout(60_000, () => socket.destroy());
  socket.on("error", () => {});
  socket.on("data", chunk => { if ((text += chunk).length > 4096) socket.destroy(); });
  socket.once("end", () => {
    // Somebody only looked whether anyone is here (listening).
    if (!text) return void socket.end();
    void apart(() => dbRead(async () => answerAccess(app, accessQuestion.parse(JSON.parse(text))))).then(
      answer => { socket.end(JSON.stringify(answer)); },
      (error: Error) => {
        if (!app.db.isOpen) return void socket.destroy();
        socket.end(JSON.stringify({ error: error.message }));
        void recordIncident(app, { area: "sandbox", code: "asset-access", severity: "warn", message: "沙箱核对附件和产物的权限失败：" + error.message });
      });
  });
}

const servers = new WeakMap<App, { server: Server; path: string; id: string }>();
const opening = new WeakMap<App, Promise<string | undefined>>();
const socketId = (path: string) => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st?.isSocket() ? `${st.dev}:${st.ino}` : undefined;
};

/** Connecting succeeds as long as the process is there, however busy it is. */
function listening(path: string) {
  return new Promise<boolean>(resolve => {
    const s = connect(path);
    s.once("connect", () => { s.end(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}

async function open(app: App, takeOver: boolean) {
  const path = join(privateHostRoot(app.home), "access");
  const mine = servers.get(app);
  if (mine && socketId(path) === mine.id) {
    // What clears /tmp goes by age, and knows a socket in use only by the name it was bound to.
    const now = new Date();
    utimesSync(path, now, now);
    return path;
  }
  // The service answers for a command line beside it. At its own start it takes the name from one.
  if (!takeOver && await listening(path)) return path;
  // Bound beside and moved into place: an omem on its way out removes only the name it bound.
  const bound = `${path}-${randomBytes(4).toString("hex")}`;
  const server = mine?.server ?? createServer({ allowHalfOpen: true }, socket => serve(app, socket));
  if (mine) await new Promise(done => { server.close(done); });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(bound, () => { server.off("error", reject); resolve(); });
  });
  server.unref();
  renameSync(bound, path);
  const id = socketId(path)!;
  servers.set(app, { server, path, id });
  if (!mine) app.events.once("close", () => {
    const last = servers.get(app)!;
    last.server.close();
    try {
      if (socketId(last.path) === last.id) rmSync(last.path);
      rmdirSync(dirname(last.path));
    } catch { /* The folder of a host that lives on, or already gone. */ }
  });
  return path;
}

/** Where a view asks; made sure of whenever a sandbox is planned. Only Linux has the view. */
export function accessSocket(app: App, takeOver = false): Promise<string | undefined> {
  if (process.platform !== "linux") return Promise.resolve(undefined);
  let going = opening.get(app);
  if (!going) {
    going = open(app, takeOver).catch((error: Error) => {
      // The run goes on: opening an attachment says it cannot be read (EIO), everything else is there.
      console.warn("[omem] 沙箱的附件权限核对没有开起来：" + error.message);
      return undefined;
    }).finally(() => { opening.delete(app); });
    opening.set(app, going);
  }
  return going;
}

/** The service: answers the views of runs that lived through its restart, and looks after the socket. */
export async function keepAccessSocket(app: App) {
  const timer = setInterval(() => { void accessSocket(app); }, 60_000).unref();
  app.events.once("close", () => { clearInterval(timer); });
  await accessSocket(app, true);
}
