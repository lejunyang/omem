// Places in the core paths where a module may add a handler (docs/v2/restructure/modules.md §3.4).
// Only types live here. A member is added together with the core path that walks it
// (`extensions(point)` in host.ts) and the first module that registers a handler.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ExtensionPoints {}
