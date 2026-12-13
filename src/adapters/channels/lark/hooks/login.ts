// The Feishu login is registered with the module's code, not when the service starts: a command or a test
// that opens the data directory without starting the service still has the platform (connections, the
// sharing check). Owned by the module, so turning the module off removes it and turning it on restores it.
import { registerLoginProvider } from "../../../../kernel/identity/connections/providers.ts";
import { larkProvider } from "../auth/lark.ts";

registerLoginProvider(larkProvider, "lark");
