---
lang: en-US
title: omem Chrome Extension – Privacy Policy
sidebar: false
aside: false
prev: false
next: false
lastUpdated: false
---

# omem Chrome Extension – Privacy Policy

**Effective date:** 2026-12-05

This policy covers the omem Chrome extension (shown in Chrome as "omem 助手"), whose source code is in the `chrome/` folder of the [omem repository](https://github.com/lejunyang/omem). The extension's interface is in Chinese; Chinese feature names are given in brackets so you can find them.

## Summary

- **No developer server.** The extension has no analytics, no ads, no telemetry and no server run by the developer. The developer never receives your data.
- **It talks only to the omem server you configure** (omem is open source and self-hosted, Apache-2.0) and to the websites you are browsing.
- **Most data stays in your browser.** Something is sent to your omem server only when you use a feature that needs it. A few things are sent automatically once you are signed in, most notably the host name and path of each web page you open (to look up Mock sets); they are listed below with what controls each one. The connection form lists them before you connect.
- **Saved logins never leave the browser.** Login-state profiles (cookies and web storage) are stored locally. Their values are never sent to omem. When the assistant helps with login state, it sees only names: profile names, cookie and storage key names with value lengths, and the account name read by an identity check you confirmed.
- **Local data is not encrypted.** It is kept in Chrome's extension storage and IndexedDB, like most extensions. Uninstalling the extension removes it.

## 1. Who receives data

| Recipient | What it is |
| --- | --- |
| Your browser | Everything the extension stores is kept in Chrome's storage for this extension (`chrome.storage`, IndexedDB). |
| Your omem server | The address you enter on the extension's options page ("omem 连接"). It is software you or your organization run, for example on `localhost`, a home or office network, or your own server. A connection can also be relayed through another omem device you paired. |
| The websites you visit | When a feature needs it, the extension requests resources from the page you are on (for example to search a page's own scripts and styles, or to show the code around an error). |

The operator of your omem server controls what happens to data after it arrives there. omem may pass content you send it to the AI models its operator has configured (for example when you ask a question or ask the assistant to write Mock data). That processing is outside the extension and is governed by whoever runs the server.

Without a signed-in omem connection, nothing is sent anywhere. The local features (DevTools network panel, Mock sets kept in this browser, login-state profiles, device simulation, element inspection) still work.

## 2. Data the extension handles, by feature

"Automatic" means it happens without a click each time, once the listed conditions are met. Every row that sends data to omem requires a signed-in connection.

| Feature | Data | When | Where it goes | How to turn it off |
| --- | --- | --- | --- | --- |
| **Connecting** (options page, "omem 连接") | Server address, the access token omem issues after you approve the sign-in, your omem user name and id | When you add and sign in to a connection | Stored locally. The token is sent to that omem server as an `Authorization` header on every request to it | Delete the connection on the options page |
| **Mock set lookup** | The site's host name and the page path (no query string, no fragment). While the Mock page of the side panel is open, also the page's origin and path, to find which project the site belongs to | Automatic: each time an `http(s)` tab loads, navigates or becomes the active tab while you are signed in. It does not depend on site access or on whether you use Mock on that site | Your omem server (`GET /api/mocks`, `GET /api/browser/site`), to find the Mock sets saved for that page. Fetched sets are cached in this browser | Remove or sign out of the connection |
| **"This page"** ("这一页", top of the side panel) | The page URL after redaction (see section 3; tracking parameters such as `utm_*` also removed), the tab title, and the first `<h1>` heading if the extension already has access to that site | **Only on sites you agreed to.** The first time a site would be queried, the side panel asks; you choose "this site", "all websites" or "never on this site", and it does not ask again. On agreed sites: automatic when you stay on a tab for 3 seconds while the side panel is open. With "query even when the side panel is closed" turned on (off by default), for every agreed tab you switch to | Your omem server (`POST /api/browser/context`), which returns related notes and documents. Results are cached for the browser session | Answer "never on this site"; remove a site from the agreed list or turn off "all websites" on the options page; add sites to the exclusion list (it overrides agreement); close the side panel. Search result pages are skipped by default. Incognito tabs, non-web pages and very long URLs are never sent |
| **Select** ("选择") | Screenshots, the selected elements' position, attributes, text, simplified HTML and styles, the page URL and title, and your note | Stored locally when you pick something; sent only when you click send | Your omem server (`POST /api/clips`), as a question or a saved note. Page URLs are redacted before sending, including those listed in the selected records. When you ask from the side panel, the current tab's redacted URL and title and this browser's id are attached | Don't use it; delete items in the Select page |
| **Diagnostics** ("诊断") | On sites you granted access to: recent page errors and stack traces, and up to 30 failed requests per tab (method, redacted URL, status or error, timing). Console messages only if you turn that on (off by default) | Collected automatically; kept in the page's memory and in session storage, cleared when the browser closes | Stays local. Sent to omem only when you click send on the Diagnostics page, with the parts you include | Don't grant site access; keep console capture off |
| **Watch** ("观察") | For each watched block: page URL (redacted), how to locate the block, your label and condition, the check interval, and the block's text | When you create a watch; then automatic checks at your interval, while Chrome is running. Local comparison uses the original normalized text | Your omem server (`/api/browser/watches`): the watch itself when created, with its baseline text redacted; the time and result of each check; redacted old and new text when the block changes. Text uses the page-text rules in section 3. If you chose "open in background", the extension opens the page in a background tab to check it, then closes it | Pause or delete the watch in the side panel |
| **Mock** ("Mock") | Mock sets (endpoints, variants, scenes); while sampling is on, the real requests and responses the page makes | Sets are stored locally or in omem as you choose. Samples are stored locally | Your omem server when you save a set to a space, or when you ask the assistant for data ("和助手说"). The assistant request carries your message, the page title, the redacted page URL, up to 60 redacted request samples and up to 60 script and API path URLs from the page, and this browser's id when the page is on the assistant allowlist. The conversation is kept by omem; the side panel reads it back from omem (`GET /api/mocks/:id/conversation`) and keeps a local copy to show while offline | Keep sets local ("只在这台浏览器"); don't use the assistant |
| **Mock scripts** | Scripts you or the assistant wrote for a Mock variant | When a page request matches that variant | Run inside a sandboxed extension page declared in the manifest, which has no access to Chrome extension APIs. Scripts are stored locally or in your omem Mock sets | Don't use script variants |
| **Recording** ("录制") and **Demo** ("演示") | Your clicks and inputs on the recorded tabs (values of password, card, one-time code and similar fields are not recorded; other values up to 500 characters are), page URLs and titles, screenshots of each step, network requests with redacted headers and bodies | Only between start and stop of a recording you start | Stored locally until you click "只保存", "整理成技能" or "记进演示", which upload it to omem (`POST /api/remote/recordings/import`); discarding deletes it | Don't record; discard the recording |
| **Assistant operates the browser** ("操作") | Lists of tabs, page text, screenshots and responses the assistant asks for; descriptions of write requests (POST, PUT, PATCH, DELETE) for approval | Automatic while at least one site is on the allowlist ("允许助手使用的站点", empty by default), or you enable tab-tidying assistant access (off by default). The extension then registers with omem and keeps asking it for new tasks (a request that waits up to about 30 seconds, then repeats) | Your omem server (`/api/browser/bridge`). Registration sends a random browser id, a browser name you can edit, the extension version and the allowlist. Each check sends one yes/no "you are present" flag. Task results are redacted (section 3). For each write request the assistant's actions trigger, omem decides whether it may go out; the extension sends the method, the redacted request URL, the redacted request body (up to 64 KB), the list of body fields that were masked, the content type, and the redacted page URL and title. Login-state tasks on allowlisted tabs: looking returns profile names, sites and settings, the names (with domain, path and flags) and value lengths of the cookies that apply to the page, the `localStorage` / `sessionStorage` key names and value lengths, and the account name from the identity check of the profile in use. Saving login settings only stores settings you confirmed in omem. Saving, switching or turning off a profile is decided by omem like a write request (allowed when you are present, otherwise asks you; your rules can refuse it); for that decision the extension sends the action, the profile name or id, the site's origin, the redacted page URL, and the page title | Leave the allowlist empty to prevent page operations; also leave tab-tidying assistant access off to stop the connection. Page contents outside the allowlist and incognito tabs are never read or operated |
| **Presence** (part of the row above) | Whether you used the keyboard or mouse in the last minute (`chrome.idle`), whether the Chrome window is focused, which tab is active, whether the side panel is open | Checked locally while the allowlist is not empty or tab-tidying assistant access is enabled | Only the resulting yes/no flag is sent to omem | Leave the allowlist empty and tab-tidying assistant access off |
| **Login state** ("登录态") | Cookie values (including HttpOnly cookies) and `localStorage` / `sessionStorage` snapshots for the sites you choose. Optional per-profile settings: which cookie and storage keys to keep ("只存这几项"), and an identity check ("怎么看出现在是谁": a same-site read-only address and one field of its JSON response) | Only when you save or switch a profile. The identity check runs a `GET` in the page when you open the Login state page, switch profiles, click "试一下" or refresh, and when the assistant looks at login state; only that one field is returned, as text of up to 200 characters with sensitive patterns masked | Values are stored in this browser only (`chrome.storage.local`, unencrypted) and **never sent to omem**. The panel shows only the length of each value. What the assistant can see is listed in the row above. Settings the assistant proposes are saved only after you confirm them in omem; you can also edit them on the Login state page | Delete profiles on the Login state page of the DevTools omem panel; remove the identity check there |
| **Device simulation** ("设备模拟") | Device profiles (size, touch, user agent) | When you use it | Stays local. See the permissions table for what the centered simulator changes | Don't use it |
| **Tab tidying** ("整理标签页") | Titles, redacted URLs (or only scheme, host and port if you choose "只发站点"), grouping and idle status of up to 300 tabs in normal windows | When you click "让助手整理", or when the assistant requests an overview after you enable "允许助手查看全部标签页" (off by default) | Sent to your omem server. Incognito tabs, non-HTTP(S) pages, page contents and the complete URLs in saved stashes are not sent | Use local rules without asking the assistant; leave assistant access off |
| **DevTools omem panel** (network, resource search) | Requests the inspected page makes, page resources | While DevTools is open on that page | Stays local, unless you add a request to a Mock set you then save to omem | Close DevTools |
| **CDP enhanced mode** ("CDP 增强") | With the mode on: requests and response bodies, page resources and script sources of the tab being debugged | Off by default. Only after you turn it on, and only while a feature that needs it is active | Stays local, used for disabling cache, network throttling, device emulation on the original page, Mock through Chrome's Fetch interception and request call stacks | Turn the switch off (popup or bottom left of the DevTools panel) |

While the side panel or DevTools panel is open and signed in, the extension also reads your account, spaces, demos and change notifications from omem to display them. These reads do not send page data.

## 3. Redaction before sending

The rules live in `chrome/src/shared/recording/recording.ts` and `chrome/src/shared/recording/page-redaction.ts` and match the omem server's own redaction rules. Masked values are replaced with `[REDACTED]`.

| What | How it is masked |
| --- | --- |
| **URLs** | User name and password in the URL removed. Query parameters whose names contain `token`, `secret`, `password` (also `passwd`, `pwd`), `ticket`, `credential`, `apikey`, `otp`, `verificationcode`, `authorization`, `cookie` or `setcookie`, or are exactly `code`, `callback`, `returnto`, `returnurl`, `redirecturi` or `redirecturl`, are masked. The fragment (`#…`) is dropped unless it is a front-end route like `#/orders`, and then only the route is kept |
| **Headers** | Headers with those names, plus `Location` and `Referer`, are masked. At most 40 headers, 400 characters each |
| **JSON bodies** | Keys matching the same names are masked at any depth; `url` / `href` values are redacted as URLs |
| **Form bodies** (`a=1&b=2`) | Values of matching keys are masked |
| **Other bodies** | Bodies that are neither JSON nor form data are replaced entirely with `[REDACTED OPAQUE BODY]`. Bodies are cut at 32 KB after masking |
| **Page text returned to the assistant and Watch text sent to omem** | URLs inside the text are redacted, `Bearer …` tokens masked, and `password=…`, `token: …`, `api_key=…` style pairs masked. In complete JSON text, sensitive values at any depth are masked without changing the other text |
| **Recorded input values** | Not recorded for password, file and hidden inputs, for fields marked as passwords, one-time codes or card numbers, and for fields whose name, id, label or placeholder looks like a password, token, verification code, card number or ID number |

Not redacted:

- **Screenshots** you take with Select or during a recording are sent as images, as captured. Screenshots returned to the assistant have the on-page credential values that the rules above recognize masked first; anything else visible on the page is in the image.
- **Content you choose to send** with Select (element text, attributes and HTML; `value` attributes of password inputs and attributes named like `token`, `secret`, `password` or `auth` are left out). Page URLs attached to it are redacted, including the current tab's URL when you ask from the side panel.
- **Mock sets** contain whatever you or the assistant put in them.

Redaction is pattern-based. It catches common names for secrets but cannot recognize every secret.

Watch keeps the original normalized baseline and pending change text in local storage for comparison and retries. Redaction applies to the outgoing copy, so a change to a secret value still triggers a report even if the redacted old and new text look the same.

## 4. Local storage and retention

| Stored data | Where | How long |
| --- | --- | --- |
| Connections and tokens, settings, the assistant allowlist, login-state profiles, device profiles, filter presets, watch tasks | `chrome.storage.local` | Until you delete them or uninstall |
| Tab-tidying settings (`omem.tabs.settings`) and the last automatic-stash count (`omem.tabs.auto`) | `chrome.storage.local` | Until you change them or uninstall |
| Saved tab stashes (`omem.tabs.stash`): complete URLs, titles, pinned state and group names and colors | `chrome.storage.local` | Until you open or delete them; at most 200 groups, 300 tabs per group. Opening normally removes the stash; you can choose to keep it |
| Recently closed tabs (`omem.tabs.closed`): complete URLs and titles | `chrome.storage.local` | 7 days, at most 500 entries; oldest entries are removed first |
| A cached copy of your recent Mock assistant conversations (the conversation id and the last messages read from omem, for the 20 most recent sets or sites) | `chrome.storage.local` | Replaced each time the side panel reads the conversation from omem; the conversations themselves are kept by your omem server |
| Select records and screenshots | IndexedDB `omem-pick` | Until you delete or clear them |
| A recording in progress | IndexedDB `omem-record` | Until you upload or discard it |
| Mock sets kept in this browser, cached copies of omem Mock sets, Mock samples | IndexedDB `omem-mock` | Until you delete them; cached omem copies are cleared when the server refuses access |
| "This page" results, failed-request lists, Mock hit lists, the assistant's task log, pending tab plans (`omem.tabs.proposal`), local URL comparison tables (`omem.tabs.snapshots`), the last tab-tidying undo record (`omem.tabs.lastApply`) and restored-tab title metadata with complete URLs (`omem.tabs.restoredTitles`) | `chrome.storage.session` | Cleared when the browser closes ("This page" results are reused for 15 minutes, at most 200 pages) |
| Recent page errors | The page's own memory | Until the page is closed or reloaded |

To delete data:

- **In the interface:** delete Select records in the side panel, profiles on the Login state page, connections on the options page, watches in the Watch page, Mock sets on the options page or in the DevTools panel.
- **Everything at once:** remove the extension in `chrome://extensions`. Chrome deletes all storage that belongs to it.
- **On your omem server:** data already sent there stays there until removed in omem. Ask your server's operator, or delete it yourself if it is your server.

## 5. Sharing and use

- The developer does not receive, collect, read or store any data from the extension.
- Data is not sold or transferred to third parties. It goes only to the omem server you configure.
- Data is not used for advertising, profiling, or determining creditworthiness or lending eligibility.
- Data is used only to provide the features described above.

## 6. Security

- **Transport:** the extension sends data to whatever address you enter. Both `https://` and `http://` are accepted, because many people run omem on `localhost` or on a local network. A plain `http://` connection to a non-local address is **not encrypted in transit**. Use HTTPS for any omem server that is not on your own machine.
- **Tokens:** sign-in uses a token issued by your omem server after you approve it in the browser. The token is sent only to that server, as a Bearer header. Requests to omem do not carry browser cookies.
- **At rest:** tokens, login-state profiles and other local data are stored unencrypted in Chrome's extension storage, protected only by your operating-system account and Chrome profile. Anyone with access to your Chrome profile files can read them.
- **Debugger:** the extension does not attach Chrome's debugger unless you turn on CDP enhanced mode. While it is attached, Chrome shows a banner on every window.

## 7. Permissions and why they are requested

| Permission | Why |
| --- | --- |
| `storage` | Store settings, connections, profiles and the other local data in section 4 |
| `unlimitedStorage` | Select screenshots, recordings and Mock samples can exceed the default storage quota |
| `tabs` | Read the current tab's URL and title for "This page", Mock, Watch, Recording and the assistant; open and close the background tabs used by Watch and the assistant; list all normal-window tabs for tidying, group or archive tabs you approve, and reopen saved tabs |
| `tabGroups` (optional) | Read and restore tab-group names and colors when you grant permission. Without it, tidying can still create unnamed groups |
| `activeTab` | Capture a screenshot of the tab you are working on when you use Select |
| `scripting` | Inject the page tools (Select overlay, recorder, Mock hooks, diagnostics buffer, watch reader, assistant actions) into pages the extension has access to |
| `sidePanel` | Show the omem side panel |
| `cookies` | Save and restore login-state profiles that you create |
| `webRequest` | Observe (not block or modify) requests: failed requests for Diagnostics, network data while you record, and the outcome of requests caused by assistant actions |
| `declarativeNetRequest` | Two narrow cases. (1) Centered device simulator: in the simulator's own tab only, set the chosen user agent and remove `X-Frame-Options` and `Content-Security-Policy` from framed documents so the page can be shown inside the simulator. Your other tabs are not affected. (2) While the assistant operates a tab: block that tab's requests to sites outside the allowlist, and hold write requests until the page hooks are ready to submit them for approval |
| `debugger` | Only for CDP enhanced mode, which is off by default and turned on by you: disable cache, throttle the network, emulate devices on the original page, Mock through Chrome's Fetch interception, request call stacks |
| `offscreen` | Host the sandboxed page that runs Mock scripts |
| `alarms` | Run Watch checks every minute, keep the assistant connection alive, and run daily tab stashing if you enable it |
| `idle` | Tell whether you used the keyboard or mouse in the last minute, to decide whether you are present when the assistant makes a write request |
| Optional host permissions (`http://*/*`, `https://*/*`, `<all_urls>`) | Requested only when you click to grant them. A single site is requested when you enable Mock, Diagnostics, Watch, the device simulator or login state for it, and your omem server's address when you connect to it. Access to all sites (`<all_urls>`) is requested when you start a recording, and when you choose to use Select from the side panel, because Chrome only allows tab screenshots with `activeTab` or all-site access. Host access is needed to run page tools on a site, to observe its requests, and to reach your omem server |

The manifest also declares a sandboxed page (`mock-sandbox.html`) for Mock scripts and two keyboard shortcuts (Alt+Shift+X for Select, Alt+Shift+S to open the side panel). The extension has no content scripts declared in the manifest. Its page scripts (Mock hooks and the diagnostics buffer) are registered for the sites you granted. **If you granted access to all sites, they run on every website.** The automatic Mock set lookup in section 2 does not rely on these scripts: it uses the tab's address from the `tabs` permission and runs for every web tab while you are signed in to omem. You can withdraw site access at any time in `chrome://extensions` → omem 助手 → Details → Site access.

The extension does not run in incognito windows unless you allow it in Chrome's extension settings; even then, "This page" and the assistant skip incognito tabs.

## 8. Limited Use

The extension's use of information it handles, including information received from Google APIs, adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including the [Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use) requirements.

## 9. Children

The extension is a developer and productivity tool. It is not directed at children under 13 and does not knowingly collect data from them.

## 10. Contact

Questions and reports go to the repository's issue tracker: <https://github.com/lejunyang/omem/issues>.

## Changes

Changes to this policy are published on this page with a new effective date. The full history of this page is in the repository's commit log.

- **2026-12-01:** first version.
- **2026-12-01:** clarified redaction of page URLs sent with Select and side-panel questions.
- **2026-12-01:** clarified redaction of Watch baseline and change text before sending, while local comparison retains the original normalized text.
- **2026-12-02:** listed what the assistant sees when it helps with login state (names and lengths, never values), the identity check, and the login-state settings you can edit.
- **2026-12-02:** login-state approval requests redact the page URL before sending it to omem.

- **2026-12-05:** added tab-tidying disclosure, local stash and closed-tab retention, session-only plans and comparison tables, and optional group metadata permission.
