import type { PluginApi } from "../../../../src/kernel/modules/plugins/types.ts";

export default function register(api: PluginApi) {
  api.authenticator({
    id: "sandboxkit-login", label: "示例身份",
    claims: token => token.startsWith("sample:"),
    verify: async token => {
      const [, person, expiry] = token.split(":");
      return person && Number(expiry) > Date.now() ? {
        externalId: person, name: "示例用户", email: `${person}@example.com`, emailVerified: true, expiresAt: Number(expiry),
      } : null;
    },
  });
}
