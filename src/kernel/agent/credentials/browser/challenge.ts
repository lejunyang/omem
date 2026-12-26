import type { App } from "../../../../core/app.ts";
import { untilAbort } from "../../../../core/util.ts";
import type { Notification } from "../../../asks/notify.ts";
import { ensureAccountHome } from "../../accounts/accounts.ts";
import { credentialMethod, type CredentialMethod } from "../credential-registry.ts";
import { stepSchema } from "../credential-schemas.ts";
import { credentialContext, credentialLoginPending, pendingBrowserAttempt, timed, usableCredential } from "../credentials.ts";
import { browserRequests, eligible, requestKey, type BrowserRequest } from "./grants.ts";

export type BrowserNotice = NonNullable<Notification["browserLogin"]>;
export type BrowserPrompt = { url?: string; until: number };

export async function currentBrowserRequest(app: App, id: string, { kind, origin, requestId }: BrowserNotice) {
  const m = credentialMethod(kind);
  const request = browserRequests(app).get(requestKey(id, kind));
  if (!m || !await eligible(app, id, m) || origin !== m.provides.browser?.origin ||
      !request || request.id !== requestId || request.until <= Date.now() || request.approving) return;
  return { m, request };
}

async function issue(app: App, id: string, m: CredentialMethod, request: BrowserRequest) {
  if (credentialLoginPending(app, id, m.kind)) {
    request.joining = pendingBrowserAttempt(app, id, m.kind);
    if (!request.joining) return;
    request.shorten(request.joining.until);
    return null;
  }
  if (await usableCredential(app, id, m.kind)) return null;
  const provider = m.provides.browser;
  if (!provider?.prepareLogin) return;
  await ensureAccountHome(app, id);
  const start = Date.now();
  const step = await timed(m, 20_000, async timeout => {
    const signal = AbortSignal.any([request.signal, timeout]);
    return untilAbort(signal, async () => provider.prepareLogin!(await credentialContext(app, id, m, signal, "check")));
  });
  if (step === null) return null;
  const { url, expiresInSec } = stepSchema.parse(step);
  if (!url || !expiresInSec || typeof step.complete !== "function") return;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return;
  request.shorten(start + expiresInSec * 1000);
  return step;
}

/** Only the private delivery outlet sees this link. Never put it in a notification or callback payload.
 * null means stale, undefined leaves the authenticated account-page fallback in place. */
export async function prepareBrowserPrompt(app: App, id: string, notice: BrowserNotice): Promise<BrowserPrompt | null | undefined> {
  const current = await currentBrowserRequest(app, id, notice);
  if (!current) return null;
  const { request, m } = current;
  const step = await (request.preparing ??= issue(app, id, m, request).catch(() => undefined));
  if ((await currentBrowserRequest(app, id, notice))?.request !== request) return null;
  return step === undefined ? undefined : { url: step?.url ?? request.joining?.url, until: request.until };
}
