import { readFileSync } from "node:fs";

let cached: string | undefined;

/**
 * The installed package's version, read from its package.json: @omem-ai/app (src/core and dist/src/core
 * both sit under the package root), or @omem-ai/cli, whose single bundled file sits in its dist.
 */
export function packageVersion(): string {
  if (cached) return cached;
  for (const rel of ["../package.json", "../../package.json", "../../../package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
      if ((pkg.name === "@omem-ai/app" || pkg.name === "@omem-ai/cli") && typeof pkg.version === "string") return (cached = pkg.version);
    } catch {}
  }
  return (cached = "dev");
}

/**
 * How a cloud sandbox runs the light CLI of this version. The public registry is named: a sandbox's
 * default npm registry may be an organization mirror without the @omem-ai packages.
 */
export const cloudCliCommand = () => `npx -y --registry=https://registry.npmjs.org @omem-ai/cli@${packageVersion()}`;
