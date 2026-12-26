import { spacesWithCapability } from "../identity/capabilities.ts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import type { RequestAuth } from "../identity/http.ts";
import { requirePerm } from "../identity/permissions.ts";
import { OWNER } from "../../core/users.ts";

export const q = <T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> => {
  const r = schema.safeParse(value ?? {});
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
};

/** The authentication hook identifies local requests too. Public routes must authenticate separately. */
export function who(req: FastifyRequest) {
  const { userId } = req as FastifyRequest & { userId?: string | null };
  if (typeof userId !== "string" || !userId.trim()) throw new HttpError(401, "请求缺少用户身份");
  return userId;
}
export const authOf = (req: FastifyRequest) => (req as FastifyRequest & { auth?: RequestAuth }).auth ?? null;

export const ownerOnly = (req: { headers: Record<string, unknown> }) => {
  if (who(req as never) !== OWNER) throw new HttpError(403, "只有本人能改关注程度和整理任务");
};

export async function formatScope(app: App, req: FastifyRequest, capability: "sources.view" | "wiki.view") {
  const { space } = q(z.object({ space: z.string().min(1).optional() }), req.query);
  if (!space) return spacesWithCapability(app, who(req), capability);
  await requirePerm(app, who(req), capability, space);
  return space;
}
