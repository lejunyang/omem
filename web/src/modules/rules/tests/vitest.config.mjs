// Standalone frontend checks. No database, service, browser profile or backend test setup.
import vue from "@vitejs/plugin-vue";

export default {
  envFile: false,
  plugins: [vue()],
  test: { include: ["web/src/modules/{rules,sources,settings}/tests/*.test.mjs"], testTransformMode: { web: ["**/*.test.mjs"] }, environment: "node", cache: false },
};
