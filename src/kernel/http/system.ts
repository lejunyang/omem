import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { OWNER } from "../../core/users.ts";
import { q, who } from "./request.ts";

export function registerSystemRoutes(server: FastifyInstance, app: App) {
  // ----------------------------------------------------------------- settings
  // ------------------------------------------------------------------- peers
  // Diagnostics and a fixed set of commands for other devices (owner only), a consistent
  // snapshot for `omem peer pull`, and forwarding to peers this instance can reach.
  server.get("/api/diag", async () => (await import("../peers/peer-exec.ts")).diag(app));
  // The service's own health (core/health.ts): the owner's, like diag; the data page's 服务状态.
  server.get("/api/incidents", async (req) => {
    const { incidentQuery, listIncidents } = await import("../base/diagnostics/incidents.ts");
    return listIncidents(app, q(incidentQuery, req.query));
  });
  server.get("/api/health", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能看服务状态");
    return (await import("../base/diagnostics/health.ts")).healthReport(app);
  });
  // Desktop and browser control (ai-auto-desktop's `aad`): is it installed, which version; install or update it through osdk.
  server.get("/api/desktop", async () => {
    const { desktopControl } = await import("../../core/tools.ts");
    return { ...desktopControl.status(), spec: desktopControl.spec() };
  });
  server.post("/api/desktop/install", async () => {
    const { desktopControl, installTool } = await import("../../core/tools.ts");
    if (!installTool("aad")) throw new HttpError(500, `安装失败：在终端运行 omem setup desktop 看详细输出（或 osdk install ${desktopControl.spec()}）`);
    return { ...desktopControl.status(), spec: desktopControl.spec() };
  });
  // Disk usage of the data directory (settings → 占用); the scan runs in a child process.
  const storageView = async (req: FastifyRequest, scan = false) => {
    const m = await import("../db/storage.ts");
    if (scan) void m.startStorageScan(app);
    const state = m.storageStatus(app);
    if (who(req) === OWNER) return state;
    const r = state.report;
    return { running: state.running, report: r && { scannedAt: r.scannedAt, ms: r.ms, db: r.db,
      files: { total: r.files.total, groups: r.files.groups } } };
  };
  server.get("/api/storage", async req => storageView(req));
  server.post("/api/storage/scan", async req => storageView(req, true));
  // Compressing stored media with ffmpeg (settings → 占用): install and detect ffmpeg, start or stop a job.
  const mediaState = async () => {
    const m = await import("../base/media/media.ts");
    return { ffmpeg: m.ffmpegStatus(), overview: m.mediaOverview(app), compressed: m.compressedSummary(app), job: m.mediaJobState(app), settings: app.config.media, cpus: (await import("node:os")).cpus().length };
  };
  const mediaOwner = (req: FastifyRequest) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能压缩附件");
  };
  server.get("/api/media", async req => {
    if (who(req) === OWNER) return mediaState();
    const { ffmpegStatus } = await import("../base/media/media.ts");
    const { ffmpeg, ffprobe, encoders } = ffmpegStatus();
    return { ffmpeg: { ffmpeg, ffprobe, encoders }, settings: app.config.media };
  });
  server.post("/api/media/ffmpeg/install", async (req) => {
    mediaOwner(req);
    const { commandExists } = await import("../agent/host/spawn.ts");
    if (!commandExists("osdk")) throw new HttpError(400, "这台机器没有 osdk：先装 osdk，或自己装 ffmpeg 放进 PATH");
    void (await import("../base/media/media.ts")).startFfmpegInstall();
    return mediaState();
  });
  server.post("/api/media/compress", async (req) => {
    mediaOwner(req);
    const o = q(z.object({
      types: z.array(z.enum(["image", "video", "audio"])).min(1),
      mode: z.enum(["lossless", "lossy"]),
      quality: z.enum(["high", "medium", "low"]).default("medium"),
      maxSide: z.number().int().min(0).max(16384).default(0),
      minBytes: z.number().int().min(0).default(0),
      deleteOriginals: z.boolean().default(true),
      limit: z.number().int().min(0).default(0),
      retryFailed: z.boolean().default(false),
    }), req.body);
    try {
      (await import("../base/media/media.ts")).startMediaJob(app, o);
    } catch (e) {
      throw new HttpError(409, (e as Error).message);
    }
    return mediaState();
  });
  server.post("/api/media/stop", async (req) => {
    mediaOwner(req);
    (await import("../base/media/media.ts")).stopMediaJob();
    return mediaState();
  });
  server.post("/api/media/resume", async (req) => {
    mediaOwner(req);
    if (!(await import("../base/media/media.ts")).resumeMediaJob(app, { stopped: true })) throw new HttpError(409, "没有可以继续的压缩，或者还没有 ffmpeg");
    return mediaState();
  });
  server.post("/api/media/delete-originals", async (req) => {
    mediaOwner(req);
    try {
      return { ...(await import("../base/media/media.ts")).deleteCompressedOriginals(app), ...(await mediaState()) };
    } catch (e) {
      throw new HttpError(409, (e as Error).message);
    }
  });
}
