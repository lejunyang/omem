/**
 * Why GitHub said no, from its answer and the scopes the connection carries (docs/v2/adapters/connectors.md,
 * “权限不够”). Some of it the person fixes by authorizing omem again (a scope); some only on GitHub
 * (an organization that restricts OAuth apps, SAML single sign-on); some not at all from here (their
 * account may not write to that repository: the repository's admins decide). A rate limit is not a
 * permission problem: it says when to try again.
 */
export type AccessProblem =
  | { kind: "scope"; missing: string[] }
  | { kind: "org"; sso: boolean; link: string | null }
  | { kind: "private" }
  | { kind: "integration" }
  | { kind: "ratelimit"; retryAt: string | null }
  | { kind: "forbidden" };

/** Scopes that include others (GitHub's own hierarchy): `repo` covers `public_repo`, and so on. */
const IMPLIED: Record<string, string[]> = {
  repo: ["public_repo", "repo:status", "repo_deployment", "repo:invite", "security_events"],
  "admin:org": ["write:org", "read:org"],
  "write:org": ["read:org"],
  user: ["read:user", "user:email", "user:follow"],
  "admin:repo_hook": ["write:repo_hook", "read:repo_hook"],
  "write:repo_hook": ["read:repo_hook"],
  "write:packages": ["read:packages"],
};
export function hasScope(have: string[], scope: string) {
  return have.includes(scope) || have.some((h) => IMPLIED[h]?.includes(scope));
}
const list = (v: string | null) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** The first https://github.com/… address in a text (GitHub names where to request access). */
function githubLink(text: string) {
  return /https:\/\/github\.com\/[^\s"')<>]+/.exec(text)?.[0]?.replace(/[.,;]+$/, "") ?? null;
}

/**
 * The reason behind a refused call, or null when it is not about access (a missing pull request, a
 * validation error). `scopes`: what the connection was granted (empty when the token does not say).
 */
export function accessProblem(r: Pick<Response, "status" | "headers">, body: string, scopes: string[]): AccessProblem | null {
  if (r.status < 400) return null;
  const h = (k: string) => r.headers.get(k);
  const remaining = h("x-ratelimit-remaining");
  if ((r.status === 403 || r.status === 429) && (remaining === "0" || h("retry-after") || /rate limit/i.test(body))) {
    const reset = Number(h("x-ratelimit-reset"));
    const after = Number(h("retry-after"));
    const at = Number.isFinite(after) && after > 0 ? Date.now() + after * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 : NaN;
    return { kind: "ratelimit", retryAt: Number.isFinite(at) ? new Date(at).toISOString() : null };
  }
  if (r.status === 403 && /OAuth App access restrictions|SAML|single sign-on|\bSSO\b/i.test(body)) {
    const sso = h("x-github-sso");
    const ssoLink = sso ? /url=(\S+)/.exec(sso)?.[1] ?? null : null;
    return { kind: "org", sso: /SAML|single sign-on|\bSSO\b/i.test(body) || !!sso, link: ssoLink ?? githubLink(body) };
  }
  const have = scopes.length ? scopes : list(h("x-oauth-scopes"));
  const accepted = list(h("x-accepted-oauth-scopes"));
  if ((r.status === 403 || r.status === 404) && accepted.length && have.length && !accepted.some((s) => hasScope(have, s)))
    return { kind: "scope", missing: accepted };
  if (r.status === 404 && have.length && !hasScope(have, "repo")) return { kind: "private" };
  if (r.status === 403 && /Resource not accessible by (integration|personal access token)/i.test(body)) return { kind: "integration" };
  if (r.status === 403) return { kind: "forbidden" };
  return null;
}
