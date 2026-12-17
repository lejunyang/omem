// The sandbox and its Git executor already share this private /tmp. Never mount a caller's cache path.
export const packageCaches = { GOMODCACHE: "/tmp/go-mod", GOCACHE: "/tmp/go-build" };

// Credentials may configure package clients, never set arbitrary process variables or commands.
// Only a local ticket URL can be substituted. Client options are public, static declaration data.
const endpoint = /^\{url\}(?:[\w-]+\/)*$/;
const domains = /^[a-zA-Z0-9*._,/-]{1,1024}$/;
const variables = new Map<string, RegExp>([
  ["GOPROXY", /^\{url\}(?:,direct)?$/], ["GOPRIVATE", domains], ["GONOPROXY", domains],
  ["GONOSUMDB", domains], ["GOSUMDB", /^sum\.golang\.org$/], ["GOAUTH", /^netrc$/],
  ["NPM_CONFIG_REGISTRY", endpoint], ["PIP_INDEX_URL", endpoint], ["UV_INDEX_URL", endpoint],
]);

export function validDownloadEnv(env: Record<string, string>) {
  const entries = Object.entries(env);
  return entries.some(([, v]) => v.startsWith("{url}")) &&
    entries.every(([k, v]) => variables.get(k)?.test(v) ||
      (/^[A-Z][A-Z0-9_]*_(INDEX|REGISTRY|DOWNLOAD)_URL$/.test(k) && !/^OMEM_/.test(k) && endpoint.test(v)));
}
