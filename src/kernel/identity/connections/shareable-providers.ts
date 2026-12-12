/**
 * Platforms whose connections people may share with members: a platform pack says so
 * (`PluginPlatform.shareable`, kept here by src/kernel/modules/plugins/catalog/platforms.ts while the pack is loaded).
 * Kept apart so the connection code can ask without importing the plugin side.
 */
const shareable = new Set<string>();

export function markShareable(provider: string) {
  shareable.add(provider);
  return () => void shareable.delete(provider);
}
export const isShareable = (provider: string) => shareable.has(provider);
