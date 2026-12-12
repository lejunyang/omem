import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { HttpError, newId, untilAbort } from "../../../core/util.ts";
import { deviceProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import type { CallContext, DeviceLease, DeviceProvider } from "../../../../packages/plugin-sdk/server.ts";
import { deviceSerial, disconnectDevice } from "./aactl.ts";

type ProviderEntry = NonNullable<ReturnType<typeof deviceProviders.get>>;
const providerTimeout = 30_000;
const leaseMinutes = 15;
const renewBefore = 60_000;
const renewRetry = 10_000;

const keySchema = z.string().min(1);
const expirySchema = z.object({ expiresAt: z.iso.datetime({ offset: true }).optional() });
const leaseSchema = expirySchema.extend({ key: keySchema, label: z.string().min(1), adb: deviceSerial, held: z.boolean().optional() });
const offersSchema = z.array(expirySchema.extend({
  key: keySchema, label: z.string().min(1), detail: z.string().optional(), held: z.boolean().optional(),
}));

const providerSpace = (entry: ProviderEntry, spaces: string[] | null) => entry.spaces.length
  ? entry.spaces.find(id => !spaces || spaces.includes(id))
  : !spaces || spaces.includes("personal") ? "personal" : spaces[0];

function callContext(app: App, userId: string, entry: ProviderEntry, space: string) {
  return entry.context(app, userId, space, AbortSignal.timeout(providerTimeout));
}

async function invoke<T>(entry: ProviderEntry, ctx: CallContext, action: string, work: () => Promise<T>) {
  try { return await untilAbort(ctx.signal, work); }
  catch (e) {
    const status = ctx.signal.reason?.name === "TimeoutError" ? 504 : 502;
    throw new HttpError(status, `${entry.def.label}${action}失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function listDeviceProviders(app: App, userId: string) {
  const spaces = accessibleSpaces(app, userId);
  const rows = await Promise.all([...deviceProviders].map(async ([id, entry]) => {
    if (entry.stopping) return null;
    const space = providerSpace(entry, spaces);
    if (!space) return null;
    const ctx = callContext(app, userId, entry, space);
    try {
      const offers = await invoke(entry, ctx, "列出设备", async () => offersSchema.parse(await entry.def.list(ctx)));
      return { id, label: entry.def.label, offers };
    } catch (e) {
      return { id, label: entry.def.label, offers: [], error: (e as Error).message };
    }
  }));
  return rows.filter(row => row !== null);
}

export type DeviceRequest = Parameters<DeviceProvider["acquire"]>[1];

export async function acquireDevice(app: App, userId: string, provider: string, req: DeviceRequest,
    alreadyHeld: (key: string) => boolean, closeSessions?: ProviderEntry["closeSessions"]) {
  const entry = deviceProviders.get(provider);
  const space = entry && providerSpace(entry, accessibleSpaces(app, userId));
  if (!entry || !space || entry.stopping) throw new HttpError(404, "找不到这个设备来源");
  entry.closeSessions ??= closeSessions;
  const ctx = callContext(app, userId, entry, space);
  return invoke(entry, ctx, "占用设备", async () => {
    const raw = await entry.def.acquire({ ...ctx, idempotencyKey: newId("da") }, { ...req, minutes: req.minutes ?? leaseMinutes });
    const parsed = leaseSchema.safeParse(raw);
    if (typeof raw?.key !== "string" || !raw.key) throw new Error("返回的设备租约缺少设备编号");
    const reservation = new DeviceReservation(app, userId, provider, entry, space, parsed.success ? parsed.data : raw);
    const held = alreadyHeld(raw.key);
    try {
      // A device the person already held was not taken by this call: nothing to record, nothing to return later.
      if (!held && raw.held !== true) audit(app, userId, "remote.device.acquire", provider, { key: raw.key, expiresAt: parsed.data?.expiresAt ?? null });
      ctx.signal.throwIfAborted();
      if (!parsed.success) throw new Error("返回的设备租约无效");
      return reservation;
    } catch (e) {
      if (!held) await reservation.close();
      throw e;
    }
  });
}

export class DeviceReservation {
  address?: string;
  private timer?: NodeJS.Timeout;
  private detach?: () => void;
  private renewing?: Promise<void>;
  private retryAt = 0;
  private state: "active" | "expired" | "closed" = "active";

  constructor(
    app: App, userId: string, provider: string, entry: ProviderEntry, space: string, info: DeviceLease,
  ) {
    this.app = app;
    this.userId = userId;
    this.provider = provider;
    this.entry = entry;
    this.space = space;
    this.info = info;
  }
  private readonly app: App;
  private readonly userId: string;
  readonly provider: string;
  private readonly entry: ProviderEntry;
  private readonly space: string;
  readonly info: DeviceLease;

  get expired() {
    return this.state !== "active" || this.entry.lifetime.aborted || Date.parse(this.info.expiresAt ?? "") <= Date.now();
  }

  track(watching: () => boolean, expire: () => void) {
    const end = () => {
      if (this.state !== "active") return;
      this.state = "expired";
      clearTimeout(this.timer);
      expire();
    };
    this.entry.lifetime.addEventListener("abort", end, { once: true });
    this.detach = () => this.entry.lifetime.removeEventListener("abort", end);
    const refresh = () => {
      clearTimeout(this.timer);
      if (this.state !== "active") return;
      const expires = Date.parse(this.info.expiresAt ?? "");
      if (!Number.isFinite(expires)) return;
      const now = Date.now();
      if (now >= expires) return end();
      const renew = !this.renewing && watching() ? this.entry.def.renew : undefined;
      const renewAt = Math.max(expires - renewBefore, this.retryAt);
      // Even while renew is in flight the current deadline still applies.
      const wakeAt = renew && renewAt > now ? Math.min(renewAt, expires) : expires;
      this.timer = setTimeout(refresh, Math.min(wakeAt - now, 2_147_483_647)).unref();
      if (renew && renewAt <= now) {
        const ctx = this.writeContext("dn");
        this.renewing = invoke(this.entry, ctx, "续期", async () =>
          expirySchema.parse(await renew.call(this.entry.def, ctx, { key: this.info.key, minutes: leaseMinutes })))
          .then(({ expiresAt }) => { if (expiresAt && !this.expired) this.info.expiresAt = expiresAt; })
          .catch(e => console.warn(`[omem] ${e.message}`))
          .finally(() => {
            this.renewing = undefined;
            this.retryAt = Date.now() + renewRetry;
            refresh();
          });
      }
    };
    refresh();
    return refresh;
  }

  private writeContext(prefix: string) {
    return { ...callContext(this.app, this.userId, this.entry, this.space), idempotencyKey: newId(prefix) };
  }

  async close() {
    if (this.state === "closed") return;
    this.state = "closed";
    this.detach?.();
    clearTimeout(this.timer);
    await this.renewing;
    if (this.address) await disconnectDevice(this.address).catch(e => console.warn(`[omem] 断开设备失败：${e.message}`));
    if (this.info.held === true) return; // theirs before this session: it stays held
    const ctx = this.writeContext("dr");
    let ok = false;
    try {
      await invoke(this.entry, ctx, "归还设备", () => this.entry.def.release(ctx, { key: this.info.key }));
      ok = true;
    } catch (e) { console.warn(`[omem] ${(e as Error).message}`); }
    try { audit(this.app, this.userId, "remote.device.release", this.provider, { key: this.info.key, ok }); }
    catch (e) { console.warn(`[omem] 写入设备归还审计失败：${(e as Error).message}`); }
  }
}
