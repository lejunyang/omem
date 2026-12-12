# 用户状态管理设计

## 概览

> 2026-11-29 界面搬家（[surfaces/design.md](../surfaces/design.md) 第二批）：界面上改叫“登录态”，代码里的 `user-state` 不变。
> 档案的编辑从 popup 搬到了 DevTools 的 omem 面板「登录态」页（`src/panel/components/UserStatePanel.vue`，纯函数在 `src/panel/login-state-view.ts`）：
> 左边按站点分组列档案，右边改名字、用在哪些站点（胶囊加输入框，回车加上，认不出的不加）、接管 cookie 和存储、应用时（只覆盖这些键 / 先清空再覆盖，下面一句说明两种的差别）、
> “存了什么”（键名、种类、HttpOnly，值只显示长度）。「把现在的登录存成一份」新建一份并马上存下当前登录，站点默认取被检查的页面。删除要在确认框里再点一次。
> 应用以后提示“已经打开的页面要刷新才会显示这个账号”并给「刷新这个标签页」，停用以后提示“浏览器里留着现在的登录，不会自动换回原来的账号”（[第九节的验证结论](../../../../docs/v2/adapters/browser-extension.md)）。
> popup 只剩一个下拉：列出这个站点能用的档案，切换或停用，切换以后同样给刷新提示和按钮（`src/popup/PopupLoginState.vue`）。下面“Popup 结构”“UI 设计”两节是最早的 popup 版本，留作历史。

用户状态管理在 popup 中作为独立 tab 提供，不与现有 Mock 管理状态耦合。它管理多套用户配置，每套配置声明域名通配符规则、接管的数据类型和覆盖策略。用户开启配置后，插件会将该配置内的数据应用到所有匹配标签页，并将后续 Cookie 与可选 WebStorage 变更同步回当前开启配置。

## Popup 结构

- popup 顶部新增 tab：
  - `Mock`
  - `用户状态`
- `Mock` tab 保持现有 Mock 管理功能。
- `用户状态` tab 使用独立组件和 composable：
  - `src/popup/components/UserStatePanel.vue`
  - `src/popup/use-user-state-context.ts`
- 共享模型与工具放在 `src/shared/user-state-profiles.ts`。
- 后台权限、Cookie、标签页、脚本注入逻辑放在独立服务模块，避免继续膨胀 `background.ts`。

## 助手设定与浏览器内的边界（2026-12-01）

档案新增可选 `keep: {cookies, localStorage, sessionStorage}` 和 `identity: {url, path, label?}`。`keep` 的每一类是键名列表，各最多 200 项、每个名字最多 256 字符。缺省沿用旧档案；显式设定后，捕获、切换和自动回写都只接管列出的键。清空模式也只清这些键。

身份探针使用同源 GET。字段路径与宿主操作规则共用解析函数，支持 `$.user.name`、数字下标和 JSON 引号下标。页面环境读取完整响应，只提取一个标量字段、转为最多 200 字符的文字并遮盖；对象、数组、缺字段和失败响应不返回身份。

后台新接口 `omem-user-state:configure` 保存设定；`omem-user-state:inspect` 返回档案摘要和键名元数据；`omem-user-state:identity` 现取一个身份字段。它们只接收扩展页面调用。Cookie 与 Storage 快照留在扩展，助手出口逐字段构造，不展开原档案或页面对象。

### 助手通道（2026-12-01）

omem 和扩展之间加一种任务 `kind: "login-state"`，扩展在 hello 里声明 `bridge-v1:login-state`。任务带 `title`（给「操作」页的任务卡直接显示），`args` 是 `{ action: "inspect" | "configure" | "capture" | "apply" | "disable", origin, profileId?, name?, settings?, reason? }`：

- `inspect` 只读，直接返回 `LoginStateResult`；
- `configure` 是本人已经在 omem 确认过的设定，扩展只校验和保存，不再判定；
- `capture` / `apply` / `disable` 执行前对 `POST omem-extension://<站点主机>/login-state/<动作>` 走 `bridge-gate` 的同一个判定入口（在场放行、不在场要批准、操作规则可拒绝），判定和任务都记审计；`reason` 只用来写摘要，不参与判定。

执行入口是 `user-state-service` 的 `executeUserStateTask`，和界面点按钮走同一批函数、同一个队列。`capture`/`apply` 只操作任务指定的标签页，`apply` 成功后刷新它一次，别的匹配页不动、数量写进 `otherMatchedTabs`。结果类型 `LoginSwitchResult`。

### 给界面留的接口

界面只发消息，不碰数据和探针：

| 消息 | 参数 | 返回 |
| --- | --- | --- |
| `omem-user-state:inspect` | `{ tabId }` | `{ ok, state: LoginStateResult }`：档案摘要（含 `keep`、`identity`）、Cookie 与存储的键名和长度、`identity?: { label }` |
| `omem-user-state:identity` | `{ profileId, tabId, identity?: LoginIdentity }` | `{ ok, identity?: { label } }`：带 identity 用未保存的草稿，否则用档案探针；校验一致，只取一次不保存 |
| `omem-user-state:configure` | `{ settings: { profile?, name?, sites, keep?: LoginKeep | null, identity?: LoginIdentity | null } }` | `{ ok, profile: { id, name } }`：保存传入的设定字段；省略不动，null 清掉；助手提议仍必带 keep |

类型在 `chrome/src/shared/user-state-settings.ts`（`LoginKeep`、`LoginIdentity`、`LoginSettings`、`UserStateSettings`、`LoginStateResult`、`LoginSwitchResult`），校验与宿主共用 `src/remote/browser-login-contract.ts`。DevTools 的登录态页显示和编辑 `keep`、`identity`，显示“当前是谁”的 `label`；popup 不放这些。

### 界面接线（2026-12-02）

界面在 `src/panel/components/` 的 `LoginKeepEditor.vue`（只存这几项）、`LoginKeyPicker.vue`（勾键名）、`LoginIdentityEditor.vue`（身份探针），纯函数在 `src/panel/login-settings-view.ts`，三条消息由 `shared/use-user-state-context.ts` 的 `inspectTab`、`probeIdentity`、`configureProfile` 发。

- **只存这几项**：勾选框的行来自 `inspect`（同名 Cookie 合成一行，值只显示长度）；`inspect` 失败或 DevTools 检查的页面不在档案的站点里时，退回用档案里已存的键名，并说明原因。已在 `keep` 里、这一页没有的键也列出来（标“现在没有”），改选时不会被悄悄去掉。保存走 `configure`：`configureProfile` 先 `restrictUserStateProfile`，所以**已存的、不在清单里的值保存时就删掉**，新加的键下次存时才有值；接管勾选项只在这一类从有键变成无键或反过来时联动，其余保留手动选择。
- **改回存整份**：扩展消息支持 `keep: null`；共享层把旧的 `updateProfile({ keep: undefined })` 调用转成 `configure`。之前裁掉的值不会回来，下次存时才是整份。助手的 `loginSettingsSchema` 仍必带清单。
- **身份探针**：保存和「试一下」之前界面都用 `identityProblem` 先查（同源、助手站点名单、字段路径写法），字段路径开头的 `$.` 由 `normalizeJsonPath` 补上。有 `keep` 的档案走 `configure`；没有 `keep` 的旧 `updateProfile({ identity })` 调用由共享层转成只带身份字段的 `configure`，不动清单、快照和接管项。省略 `identity` 保留原探针，`identity: null` 清掉。`identity` 消息支持草稿，只取一次不保存。组件 `LoginIdentityEditor.vue` 的「试一下」只试不存：表单里的草稿过了本地校验后经 `probeIdentity(profile.id, tabId, 草稿)` 取一次（`tryIdentityDraft`），不保存、不发 saved；按钮始终写“试一下”，表单有没保存的修改时结果后面跟一句“· 还没保存”。「保存」是单独的按钮。有清单的档案清除探针时显式传 `identity: null`。
- **现在是谁**：在用的那份和选中的那份（有探针、检查的页面在档案的站点里）各发一次 `identity`；触发条件是 `whoWatchKey` 变了（打开页面、换选中、在用的变了、探针改了、页面跳走）以及本人在页面上切换、停用以后。失败不显示。
- **切换后的提示**：只对本人在面板上的切换，放在列表上方，带「刷新当前页」（刷新被检查的标签页）；助手经通道切换时后台已经刷新被操作的那一页。
- **没有的**：设定由谁定的（助手提议还是本人改）档案里不记，界面不标。

## 数据模型

```ts
export interface UserStateProfile {
  id: string;
  name: string;
  enabled: boolean;
  matchPatterns: string[];
  controls: {
    cookie: boolean;
    webStorage: boolean;
  };
  applyMode: "clear-then-apply" | "patch-only";
  cookieJar: StoredCookie[];
  storageByScope: Record<string, StoredWebStorage>;
  createdAt: number;
  updatedAt: number;
}

export interface StoredCookie {
  storeId?: string;
  partitionKey?: unknown;
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  expirationDate?: number;
}

export interface StoredWebStorage {
  scope: {
    origin: string;
    topLevelSite: string;
    frameUrl: string;
  };
  localStorage: Record<string, string>;
  sessionStorageByTab: Record<string, Record<string, string>>;
}
```

说明：

- `cookie` 新建配置时默认 `true`。
- `webStorage` 新建配置时默认 `false`。
- 同一时间只允许一个 `enabled: true` 的配置。
- `matchPatterns` 支持多个通配符规则，规则会用于标签页匹配和权限 origin 推导；同一配置可同时覆盖 SSO 域名和目标站点域名，便于保存完整登录态。
- Cookie 唯一键必须包含 `storeId + partitionKey + name + domain + path`，避免分区 Cookie 与未分区 Cookie 混淆。
- WebStorage 使用 `storageByScope`，scope 至少包含 `origin`、`topLevelSite` 和 `frameUrl`，避免 storage partitioning 下把不同分区合并。
- `sessionStorageByTab` 使用插件内部 tab 维度 key，避免把不同标签页的 sessionStorage 混在一起。

## 存储 Key

- `omem.userStateProfiles`
- `omem.activeUserStateProfileId`
- `omem.userStateRuntime`

`userStateRuntime` 用于保存短期同步状态、事务标记和注入状态，不用于长期保存敏感快照。长期数据保存在 profile 内。

## 权限策略

manifest 新增：

- `permissions`: `cookies`、`scripting`、`tabs`
- `optional_host_permissions`: `http://*/*`、`https://*/*`

权限申请流程：

1. 用户创建或开启配置。
2. 根据 `matchPatterns` 推导所需 origin。
3. 若 `controls.cookie` 或 `controls.webStorage` 为 true，则检查 host 权限。
4. 缺权限时在用户手势内调用 `chrome.permissions.request()`。
5. 用户拒绝时，配置保持未开启，并在 UI 展示授权失败原因。

## 域名通配符

首版支持：

- `example.com`
- `*.example.com`
- `https://example.com/*`
- `https://*.example.com/*`
- `http://localhost:*/*`

规则处理：

- 保存前做 normalize 和校验。
- 用规则匹配 tab URL。
- 用规则推导权限 origin。
- popup 新建入口使用 tag 输入，支持一次创建包含多个域名规则的 profile。
- 因为同一时间只允许一套配置开启，重叠规则首版只提示，不需要优先级。

## Cookie 同步

开启配置时：

1. 找到所有匹配标签页。
2. 若 `applyMode` 为 `clear-then-apply`，删除匹配域名范围内配置管理的 Cookie。
3. 将 `cookieJar` 写入浏览器 Cookie store，分区 Cookie 必须带回原始 `partitionKey`。
4. 标记本次写入事务，避免监听器把插件自身写入再次同步回配置。

监听变更：

- background 注册 `chrome.cookies.onChanged`。
- 只在存在 active profile 且 `controls.cookie = true` 时处理。
- 判断 Cookie domain 是否匹配 active profile。
- 以 `storeId + partitionKey + name + domain + path` 定位 Cookie。
- 若变更来源属于当前插件写入事务，则忽略。
- 否则同步到 active profile 的 `cookieJar`。

## Partitioned Cookie

- 读取 Cookie 时完整保留 `partitionKey`。
- 写入 Cookie 时，如果原 Cookie 带 `partitionKey`，必须传回 `chrome.cookies.set()`。
- 删除 Cookie 时，如果目标 Cookie 带 `partitionKey`，必须传给 `chrome.cookies.remove()`。
- 如果浏览器版本或 API 不支持 `partitionKey`，对应字段为空，按未分区 Cookie 处理。
- UI 中不要求首版直接编辑 `partitionKey`，但数据预览可以显示“分区 Cookie”标记。

## WebStorage 同步

开启配置时：

1. 找到所有匹配标签页。
2. 若 `controls.webStorage = false`，不注入脚本、不读取、不覆盖 WebStorage。
3. 若 `controls.webStorage = true`，向所有匹配标签页的顶层 frame 注入 content bridge 和 MAIN world hook。
4. 根据 `applyMode` 对页面 `localStorage/sessionStorage` 执行清空后覆盖或只覆盖配置键。
5. 注入脚本 patch `Storage.prototype.setItem/removeItem/clear`，捕获页面自身操作。
6. 同时监听 `storage` 事件，补充捕获其它同源页面触发的变更。

消息链路：

1. MAIN world hook 捕获操作。
2. 页面内通过 `window.postMessage` 或 DOM 自定义事件发给 isolated content bridge。
3. content bridge 校验消息来源和扩展注入标记后调用 `chrome.runtime.sendMessage()`。
4. background 判断 active profile、match pattern、事务标记后写入 `chrome.storage.local`。

## Storage Partitioning

- WebStorage 不存在可供扩展全局枚举所有分区的 API。
- 顶层页面首版按 `origin + topLevelSite + frameUrl` 生成 `storageScopeKey`。
- 首版默认只注入顶层 frame，覆盖一方站点状态。
- 第三方 iframe storage partition 作为受限增强：只有 frame 实际存在、匹配规则且可注入时才能读写。
- 若后续支持 iframe，需要使用 `allFrames: true`，并将 iframe 数据按 `origin + topLevelSite + frameUrl` 分开保存。
- 恢复时只能恢复当前已打开且可注入的分区，不能恢复未打开 frame 的 WebStorage 分区。

## 防循环与一致性

这是核心约束，所有实现必须遵守：

- 每次“切换配置、覆盖 Cookie、覆盖 WebStorage”都创建 `operationId`。
- 插件主动写入浏览器数据前，将 `operationId`、profileId、目标 tab/origin、数据类型写入 runtime guard。
- Cookie 监听器收到 `chrome.cookies.onChanged` 时，若命中 runtime guard，忽略并消耗或延迟清理 guard。
- WebStorage hook 在执行插件下发的覆盖命令时设置页面内 `applyingOperationId`，patch 到的写入如果属于当前覆盖命令，不回传为用户变更。
- background 收到 WebStorage 消息时再次校验 `operationId` 和来源；插件自身覆盖写入不写回 profile。
- 对同一 profile 的 storage 写入串行化，避免并发消息乱序覆盖。
- 每个同步事件保存 `source: "browser" | "extension"`；只有 `browser` 来源可更新 profile 快照。

## 错误处理

- 权限拒绝：配置不开启，UI 显示“缺少域名权限”。
- Cookie 写入失败：保留错误详情，允许重试。
- 脚本注入失败：该 tab 标记为“注入失败”，不影响其它匹配 tab。
- 特殊页面不可操作：显示“当前页面不支持用户状态管理”。
- 通配符无效：阻止保存配置并展示校验错误。
- Storage patch 冲突：记录错误并允许用户关闭 Storage 接管。

## UI 设计

用户状态 tab 包含：

- 顶部状态：当前开启配置、匹配 tab 数、最近同步时间。
- 配置列表：名称、域名规则、能力标签、开启状态、错误状态。
- 配置详情：
  - 名称
  - 域名通配符规则
  - 接管 Cookie checkbox，默认开启
  - 接管 Storage checkbox，默认关闭
  - 覆盖策略：清空后覆盖 / 只覆盖配置键
  - 开启 / 停用 / 应用到匹配页面 / 捕获当前匹配页面状态
- 数据预览：
  - Cookie 数量
  - localStorage key 数量
  - sessionStorage tab 数量

## 验证策略

### 助手通道的验证（2026-12-01）

- `pnpm --filter omem-chrome run check`（类型、单元测试、构建）。
- `user-state-login.e2e.test.ts` 的 `assistant` 场景：本地登录站 + 假 omem，看键名 → 保存设定 → 存 A → 换 B → 切回 → 探针读到 A。
- omem：`test/browser-bridge-login.test.ts` 用假扩展覆盖能力检查、提议的批准/拒绝/超时、存切的在场/规则判定和审计。

- 单元测试：
  - 配置 normalizer。
  - 通配符匹配与权限 origin 推导。
  - active profile 单例约束。
  - Cookie 变更同步和 runtime guard 防循环。
  - WebStorage 消息归一化和 operationId 过滤。
- 集成构建：
  - `pnpm typecheck`
  - `pnpm test`
  - `pnpm build`
  - `pnpm test:e2e`
- 浏览器验证：
  - 新建 Cookie-only 配置并切换。
  - 新建 Cookie + Storage 配置并确认 Storage 默认不勾选、勾选后才注入。
- 验证分区 Cookie 的 `partitionKey` 可保存、写入和删除。
- 验证顶层页面 storage 使用 `storageScopeKey` 保存，不与其它 top-level site 分区混淆。
  - 在测试页执行 `localStorage.setItem/removeItem/clear`，确认同步到插件。
  - 插件切换配置覆盖 storage 时，不产生重复同步或死循环。
  - 多个匹配标签页同时打开时，覆盖和同步都只作用于 active profile。
