import { dbTurn, dbTurnAtFirstQuery, dbEvent, dbAfter } from "../../../core/db.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { HttpError, newId, untilAbort } from "../../../core/util.ts";
import { deviceProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import type { CallContext, DeviceLease, DeviceProvider } from "../../../../packages/plugin-sdk/server.ts";
import { deviceSerial, disconnectDevice } from "./aactl.ts";
import { callContext, loginCurrent, providerAccount, providerSpace, requireProvider, type ProviderAccount, type ProviderEntry } from "./access.ts";

const leaseMinutes = 15;
const renewBefore = 60_000;
const renewRetry = 10_000;

const keySchema = z.string().min(1);
const expirySchema = z.object({ expiresAt: z.iso.datetime({ offset: true }).optional() });
const leaseSchema = expirySchema.extend({ key: keySchema, label: z.string().min(1), adb: deviceSerial, held: z.boolean().optional() });
const offersSchema = z.array(expirySchema.extend({
  key: keySchema, label: z.string().min(1), detail: z.string().optional(), held: z.boolean().optional(),
}));

async function invoke<T>(entry: ProviderEntry, ctx: CallContext, action: string, work: () => Promise<T>) {
  try { return await untilAbort(ctx.signal, work); }
  catch (e) {
    if (e instanceof HttpError) throw e;
    const status = ctx.signal.reason?.name === "TimeoutError" ? 504 : 502;
    // Credentials and upstream diagnostics are private to the plugin.
    if ("login" in ctx) {
      if (e instanceof Error && "code" in e && e.code === "DEVICE_LOGIN_REQUIRED") throw new HttpError(403, "请重新连接自己的账号");
      throw new HttpError(status, `${entry.def.label}${action}失败，请确认账号和设备状态后重试`);
    }
    throw new HttpError(status, `${entry.def.label}${action}失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function listDeviceProviders(app: App, userId: string) {
  const rows = await Promise.all([...deviceProviders].map(async ([id, entry]) => dbTurn(async () => {
    const space = await providerSpace(app, userId, entry);
    if (!space) return null;
    const row = { id, label: entry.def.label, offers: [] };
    let account: ProviderAccount;
    try {
      account = await providerAccount(app, userId, entry);
      const ctx = await callContext(app, userId, entry, space, account);
      const offers = await invoke(entry, ctx, "列出设备", async () => offersSchema.parse(await entry.def.list(ctx)));
      if (space !== await providerSpace(app, userId, entry) || !await loginCurrent(app, userId, account)) return null;
      return { ...row, offers };
    } catch (e) {
      if (account && e instanceof HttpError && e.status === 403)
        return { ...row, login: { kind: account.kind, name: account.name } };
      return { ...row, error: e instanceof HttpError ? e.message : "暂时无法使用这个设备来源" };
    }
  })));
  return rows.filter(row => row !== null);
}

export type DeviceRequest = Parameters<DeviceProvider["acquire"]>[1];

export async function acquireDevice(app: App, userId: string, provider: string, req: DeviceRequest,
    alreadyHeld: (key: string) => boolean, closeSessions?: ProviderEntry["closeSessions"]) {
  const { entry, space, account } = await requireProvider(app, userId, provider);
  entry.closeSessions ??= closeSessions;
  const ctx = await callContext(app, userId, entry, space, account);
  return invoke(entry, ctx, "占用设备", async () => {
    const raw = await entry.def.acquire({ ...ctx, idempotencyKey: newId("da") }, { ...req, minutes: req.minutes ?? leaseMinutes });
    const parsed = leaseSchema.safeParse(raw);
    if (typeof raw?.key !== "string" || !raw.key) throw new Error("返回的设备租约缺少设备编号");
    const reservation = new DeviceReservation(app, userId, provider, entry, space, account, parsed.success ? parsed.data : raw);
    const held = alreadyHeld(raw.key);
    try {
      // A device the person already held was not taken by this call: nothing to record, nothing to return later.
      if (!held && raw.held !== true) await audit(app, userId, "remote.device.acquire", provider, { key: raw.key, expiresAt: parsed.data?.expiresAt ?? null });
      ctx.signal.throwIfAborted();
      if (!parsed.success) throw new Error("返回的设备租约无效");
      if (!await reservation.authorized()) throw new HttpError(403, "使用这个设备来源的权限已失效");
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
    app: App, userId: string, provider: string, entry: ProviderEntry, space: string, account: ProviderAccount, info: DeviceLease,
  ) {
    this.app = app;
    this.userId = userId;
    this.provider = provider;
    this.entry = entry;
    this.space = space;
    this.account = account;
    this.info = info;
  }
  private readonly app: App;
  private readonly userId: string;
  readonly provider: string;
  private readonly entry: ProviderEntry;
  private readonly space: string;
  private readonly account: ProviderAccount;
  readonly info: DeviceLease;

  get expired() {
    return this.state !== "active" || this.entry.lifetime.aborted || !!this.account?.lifetime.aborted ||
      Date.parse(this.info.expiresAt ?? "") <= Date.now();
  }

  async authorized() {
    return await providerSpace(this.app, this.userId, this.entry) === this.space && await loginCurrent(this.app, this.userId, this.account);
  }

  async track(watching: () => boolean, expire: () => unknown) {
    const end = () => dbTurn(async () => {
      if (this.state !== "active") return;
      this.state = "expired";
      clearTimeout(this.timer);
      await expire();
    });
    this.entry.lifetime.addEventListener("abort", end, { once: true });
    const check = (user: string) => dbTurnAtFirstQuery(async () => { if (user === this.userId && !await this.authorized()) await end(); });
    this.app.events.on("member-access", check);
    this.account?.lifetime.addEventListener("abort", end, { once: true });
    this.detach = () => {
      this.entry.lifetime.removeEventListener("abort", end);
      this.app.events.off("member-access", check);
      this.account?.lifetime.removeEventListener("abort", end);
    };
    const refresh = async () => {
      clearTimeout(this.timer);
      if (this.state !== "active") return;
      if (!await this.authorized()) return end();
      const expires = Date.parse(this.info.expiresAt ?? "");
      const now = Date.now();
      if (!Number.isFinite(expires)) {
        this.timer = setTimeout(() => dbEvent(() => refresh()), 30_000).unref();
        return;
      }
      if (now >= expires) return end();
      const renew = !this.renewing && watching() ? this.entry.def.renew : undefined;
      const renewAt = Math.max(expires - renewBefore, this.retryAt);
      // Even while renew is in flight the current deadline still applies.
      const wakeAt = renew && renewAt > now ? Math.min(renewAt, expires) : expires;
      this.timer = setTimeout(() => dbEvent(() => refresh()), Math.min(wakeAt - now, 30_000)).unref();
      if (renew && renewAt <= now) {
        let ctx;
        try { ctx = await this.writeContext("dn"); } catch { return end(); }
        this.renewing = invoke(this.entry, ctx, "续期", async () =>
          expirySchema.parse(await renew.call(this.entry.def, ctx, { key: this.info.key, minutes: leaseMinutes })))
          .then(({ expiresAt }) => dbAfter(async () => {
            if (expiresAt && !this.expired) this.info.expiresAt = expiresAt;
            await audit(this.app, this.userId, "remote.device.renew", this.provider, { key: this.info.key, ok: true, expiresAt: expiresAt ?? null });
          }), e => dbAfter(async () => {
            await audit(this.app, this.userId, "remote.device.renew", this.provider, { key: this.info.key, ok: false });
            throw e;
          }))
          .catch(e => console.warn(`[omem] ${e.message}`))
          .finally(() => dbAfter(async () => {
            this.renewing = undefined;
            this.retryAt = Date.now() + renewRetry;
            await refresh();
          }));
      }
    };
    await refresh();
    return refresh;
  }

  private async writeContext(prefix: string) {
    return { ...await callContext(this.app, this.userId, this.entry, this.space, this.account), idempotencyKey: newId(prefix) };
  }

  async close() {
    if (this.state === "closed") return;
    this.state = "closed";
    this.detach?.();
    clearTimeout(this.timer);
    await this.renewing;
    if (this.address) await disconnectDevice(this.address).catch(e => console.warn(`[omem] 断开设备失败：${e.message}`));
    if (this.info.held === true) return; // theirs before this session: it stays held
    let ok = false;
    try {
      if (this.entry.lifetime.aborted || !await loginCurrent(this.app, this.userId, this.account)) return;
      const ctx = await this.writeContext("dr");
      await invoke(this.entry, ctx, "归还设备", () => this.entry.def.release(ctx, { key: this.info.key }));
      ok = true;
    } catch (e) { console.warn(`[omem] ${(e as Error).message}`); }
    finally {
      try { await audit(this.app, this.userId, "remote.device.release", this.provider, { key: this.info.key, ok }); }
      catch (e) { console.warn(`[omem] 写入设备归还审计失败：${(e as Error).message}`); }
    }
  }
}
