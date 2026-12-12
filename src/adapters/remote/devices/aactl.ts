import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { assistCommand } from "../browser/aad.ts";

const run = promisify(execFile);

export function isAdbAddress(value: string) {
  const match = /^(\[[\da-f:.]+\]|[a-z\d._-]+):(\d{1,5})$/i.exec(value);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) return false;
  const host = match[1];
  if (host.startsWith("[")) return isIP(host.slice(1, -1)) === 6;
  return host.length <= 254 && host.replace(/\.$/, "").split(".").every(label =>
    /^[a-z\d_](?:[a-z\d_-]{0,61}[a-z\d_])?$/i.test(label));
}

export const deviceSerial = z.string().min(1).max(512).regex(/^[^\s\x00-\x1f\x7f-][^\s\x00-\x1f\x7f]*$/, "请输入有效的设备序列号");

const envelope = z.object({
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.object({ code: z.string().optional(), message: z.string() }).nullish(),
});

async function aactl<T>(args: string[], schema: z.ZodType<T>, unsupported?: (error: NonNullable<z.infer<typeof envelope>["error"]>) => boolean): Promise<T | undefined> {
  const [bin, ...prefix] = assistCommand("aactl");
  const result = await run(bin, [...prefix, ...args, "--json"], { encoding: "utf8", windowsHide: true, timeout: 20_000 })
    .catch((error: Error & { stdout?: string; stderr?: string }) => ({ stdout: error.stdout ?? "", stderr: error.stderr ?? "", error }));
  const command = `aactl ${args.slice(0, 2).join(" ")}`;
  let value: z.infer<typeof envelope>;
  try { value = envelope.parse(JSON.parse(result.stdout)); }
  catch {
    const detail = result.stderr.trim().slice(0, 300) || ("error" in result ? result.error.message.split("\n")[0] : "输出不是 JSON");
    throw new HttpError(502, `${command} 没能运行：${detail}`);
  }
  if (!value.ok) {
    if (value.error && unsupported?.(value.error)) return;
    throw new HttpError(502, `${command}：${value.error?.message ?? "失败"}`);
  }
  const parsed = schema.safeParse(value.data);
  if (!parsed.success || "error" in result) throw new HttpError(502, `${command} 没有返回有效结果`);
  return parsed.data;
}

const devices = z.object({
  devices: z.array(z.object({ serial: z.string(), model: z.string().nullish(), state: z.string() })),
});

export async function attachedDevices() {
  return (await aactl(["devices", "list"], devices))!.devices;
}

export async function connectDevice(address: string) {
  if (!isAdbAddress(address)) throw new HttpError(400, "设备地址要写成 host:port");
  const result = (await aactl(["devices", "connect", address], z.object({
    serial: deviceSerial.optional(), endpoint: z.string().optional(),
  })))!;
  return result.serial ?? result.endpoint ?? address;
}

export async function disconnectDevice(address: string) {
  if (!isAdbAddress(address)) throw new HttpError(400, "设备地址要写成 host:port");
  const result = await aactl(["devices", "disconnect", address], z.unknown().transform(() => true), error =>
    error.code === "INVALID_ARGUMENT" && /Unknown devices command/i.test(error.message));
  if (result !== undefined) return;
  // aactl 0.0.1 has no disconnect command. Use the exact ADB that aactl resolved.
  const { adbPath } = (await aactl(["doctor"], z.object({ adbPath: z.string().refine(isAbsolute) })))!;
  await run(adbPath, ["disconnect", address], { windowsHide: true, timeout: 20_000 });
}
