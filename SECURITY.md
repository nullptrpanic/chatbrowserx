# Security Policy

## Trust boundaries and controls

- **Extension vs. webpage isolation**: Page/content scripts never receive provider credentials,
  Sandbox tokens, task repositories, or attachment bytes. Settings reads and writes reject
  content-script/page senders and are restricted to trusted extension views.
- **Provider credential isolation**: Provider credentials (Codex Access Token, Gemini API Key) are
  stored per provider in `chrome.storage.local` and written to explicit `providerId` slots so
  concurrent settings edits or multiple settings windows cannot cross-write credentials across
  providers. Gemini API keys are sent only in the `x-goog-api-key` header, never in URL query
  parameters.
- **Sandbox credential origin binding**: The optional Sandbox Bearer token is stored bound to the
  normalized Sandbox server origin (`{ server, token }`). Changing the Sandbox server URL unbinds or
  clears the previous token before probes or requests run, failing closed so a token is never sent to
  a different server origin.
- **Sandbox console token handling**: The Sandbox web console consumes its `#token=...` viewer token
  into tab-scoped `sessionStorage` and immediately strips the token from the address bar via
  `history.replaceState`.
- **Fixed provider endpoints**: Upstream model endpoints are fixed to the Codex Responses API
  (`https://chatgpt.com/backend-api/codex/`) and the Gemini Developer API
  (`https://generativelanguage.googleapis.com/v1beta`). Arbitrary custom model base URLs are not
  accepted. Only the optional Sandbox server URL is user-configured.
- **Model-visible tool & URL boundaries**: Built-in tools are limited to reviewed browser inspection,
  structured user-visible browser actions, bounded in-memory CDP network capture, local conversation
  history lookup, task progress reporting, and (when configured) Sandbox execution. No raw-CDP
  command tool or arbitrary JavaScript evaluation tool is exposed to models. All model-visible URLs
  returned by browser tools strip userinfo (`user:pass@`), strip URL fragments (`#...`), and redact
  sensitive query parameters.
- **Tool provenance & multi-turn integrity**: Model requests preserve structured `functionCall` /
  `functionResponse` provenance separate from human user messages so untrusted webpage/tool output is
  not merged into user instructions. Persisted leases prevent concurrent workers from executing the
  same task simultaneously, and cross-provider session migration preserves the native session until
  the target provider succeeds.

## Credentials, diagnostics, and release audit

- Never include real Access Tokens, API keys, Sandbox Bearer tokens, cookies, request headers,
  screenshots, or private page content in issues, tests, traces, benchmark reports, or commits.
- Provider HTTP error handling discards raw upstream error bodies after normalizing status/error
  codes, preventing upstream responses or echoed headers from leaking into UI state or logs.
- `npm run audit:bundle` verifies the production `dist/` build against exact manifest permissions
  (`activeTab`, `alarms`, `contextMenus`, `debugger`, `scripting`, `sidePanel`, `storage`, `tabs`)
  and host permissions (`<all_urls>`, no `optional_host_permissions`), and rejects source maps,
  raw-CDP model-tool markers, `chrome.permissions.request`, dynamic code evaluation (`eval` /
  `new Function`), `NODE_ENV`/`jsxDEV` residue, E2E/dev fixtures, excluded media features, and
  embedded credential shapes.

## Permissions

`<all_urls>` and `debugger` are required for user-initiated screenshots, page translation, reviewed
browser automation, and explicit in-memory network capture on user-opened HTTP(S) tabs. Browser
internal schemes (`chrome://`, `chrome-extension://`, `devtools://`, `file://`, etc.) and
credential-bearing URLs are rejected.

## Reporting a vulnerability

Report vulnerabilities privately through the GitHub repository's security-advisory channel. Include
the affected commit or version, a minimal reproduction, and sanitized error codes. Never include live
credentials or private page content.
