import { dbLater, dbEvent, dbAfter } from "../../core/db.ts";
import type { Server } from "node:http";
import type { App } from "../../core/app.ts";
import { parsePortRange } from "../../core/config.ts";
import { directListeners, noteDirectBusy, noteDirectListening, onPreviewsChanged, useDirectRange } from "./previews.ts";
import { noteDirectPorts } from "../http/origin.ts";
import { closeServer, listenOn, previewServer } from "./preview-open.ts";

/**
 * Each preview's own port (`preview.ports`, docs/v2/loops/coding/preview.md “给别人看”): for projects whose dev
 * server does not take a base path (asset addresses written as `http://localhost:<port>/`, a router
 * base fixed in code, micro-frontends fetching each other by port). A preview whose command does not
 * set OMEM_PREVIEW_BASE gets a port of the range (agents/previews.ts `allocateDirect`); that port serves
 * it from `/` with the same checks as the preview port (server/preview-open.ts, `Mount` `direct`).
 *
 * The listeners follow the records: a port listens while its preview runs, while its link can start it
 * again (it stopped for being idle or with omem), and for a while after it ended otherwise (its link says
 * so); then it closes. All close when omem stops.
 */
export type DirectPorts = { stop: () => Promise<void>; listening: () => { id: string; port: number }[]; settled: () => Promise<void> };

export async function startPreviewDirect(app: App, host: string, ownPorts: number[], quiet = false): Promise<DirectPorts | null> {
  const range = parsePortRange(app.config.preview?.ports);
  if (!range) return null;
  const clash = ownPorts.find((p) => p >= range.from && p <= range.to);
  if (clash) {
    console.error(`[omem] preview.ports（${range.from}-${range.to}）包含 omem 自己用的端口 ${clash}，直通端口没有启动`);
    return null;
  }
  useDirectRange(app, range);
  noteDirectPorts(range);
  const open = new Map<number, { id: string; server: Server }>();
  let stopped = false;
  let chain: Promise<void> = Promise.resolve();

  const reconcile = async () => {
    if (stopped) return;
    const want = new Map((await directListeners(app)).map((x) => [x.port, x.id]));
    for (const [port, l] of [...open]) {
      if (want.get(port) === l.id) continue;
      open.delete(port);
      await closeServer(l.server);
    }
    for (const [port, id] of want) {
      if (open.has(port) || stopped) continue;
      const server = previewServer(app, { kind: "direct", id, port });
      try {
        await listenOn(server, port, host);
      } catch (e) {
        noteDirectBusy(app, id, port, (e as NodeJS.ErrnoException).code ?? (e as Error).message);
        continue;
      }
      // Stopped while it came up: it goes again at once.
      if (stopped) {
        await closeServer(server);
        continue;
      }
      open.set(port, { id, server });
      noteDirectListening(app, id, port);
    }
  };
  const sync = () => {
    chain = chain.then(() => dbAfter(() => reconcile())).catch((e) => console.error(`[omem] 直通端口出错：${(e as Error).message}`));
    return chain;
  };
  const off = onPreviewsChanged((a) => {
    if (a === app) dbLater(() => sync());
  });
  // Ended ones stop answering after a while: looked at once a minute.
  const timer = setInterval(() => dbEvent(() => sync()), 60_000);
  timer.unref();
  await sync();
  if (!quiet) console.log(`omem 预览直通端口：${host}:${range.from}-${range.to}（每个预览一个）`);
  return {
    listening: () => [...open].map(([port, l]) => ({ id: l.id, port })),
    settled: () => chain,
    stop: async () => {
      stopped = true;
      off();
      clearInterval(timer);
      await chain;
      const all = [...open.values()];
      open.clear();
      await Promise.all(all.map((l) => closeServer(l.server)));
      useDirectRange(app, null);
      noteDirectPorts(null);
    },
  };
}
