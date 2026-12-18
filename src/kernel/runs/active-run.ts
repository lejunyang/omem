import { AsyncLocalStorage } from "node:async_hooks";

/** The verified run is resolved by consumers in their own library. Tool and worker scopes share this id. */
export const activeRunId = new AsyncLocalStorage<string>();
