# Privacy

## Data stored locally

ChatBrowserX stores conversations, tasks, runs, durable `AgentSession` continuation items (including
compaction records), ordinary messages, runtime supplements, events, checkpoints, recorded tool
calls/outputs, and attachment references in IndexedDB. User-added images, user-triggered screenshots,
and agent-requested viewport screenshots are stored as bounded IndexedDB `Blob` records and
referenced by attachment ID; base64 image data is not written into task checkpoints.

Interface settings, provider selection, optional Sandbox server URL, provider-scoped credentials
(Codex Access Token, Gemini API Key), and the server-origin-bound Sandbox Bearer token are stored in
`chrome.storage.local`, restricted to trusted extension contexts.

Data is not stored in `chrome.storage.sync`. Clearing or deleting a conversation stops unfinished
work for that conversation and removes its messages, tasks, sessions, events, checkpoints, and
attachment references. Unreferenced attachments are reclaimed during cleanup.

## Data sent to model providers

ChatBrowserX supports two fixed-endpoint model providers, selected in Settings:

- **Codex** (`https://chatgpt.com/backend-api/codex/`): authenticates with a manually entered Access
  Token or an optional Sandbox-synced credential (`credentialSource: "sandbox"`). Agent turns may
  invoke Codex hosted web search when tool use is enabled.
- **Gemini** (`https://generativelanguage.googleapis.com/v1beta`): authenticates with a manually
  entered Google API Key sent only in the `x-goog-api-key` HTTPS header (never in URL query
  parameters). On Gemini 3+/4 models that support tool combination, agent turns may combine Gemini
  hosted Google Search with local tools.

For an agent task, the active provider receives:

- the durable `AgentSession` history for the conversation (or a portable history rebuilt from durable
  messages, supplements, and confirmed tool results when switching providers across a compacted
  session), bounded by context compaction when approaching or exceeding the model's context window;
- images explicitly attached by the user to messages or supplements, plus bounded browser screenshots
  produced when the agent calls the screenshot inspection tool;
- browser, history, progress, and (when configured) Sandbox tool outputs selected during the task;
- the fixed runtime safety instructions plus the user's configured system prompt.

For region or selection translation, only the explicitly selected text (and, for region translation,
bounded surrounding text context — never page pixels) is sent to the provider, model, and reasoning
effort snapshotted when the translation starts.

Page data is read only when the user initiates a translation/screenshot or when the active agent
explicitly invokes a browser tool while executing a task; it is not silently attached to every
request. Explicit attachments and page captures may contain sensitive information; attach or inspect
only data you are authorized to share with your configured provider.

## Data sent to an optional Sandbox server

If you configure a Sandbox server URL in Settings, ChatBrowserX contacts only that user-configured
origin to check console availability, run Sandbox shell tool commands invoked by the agent, and
(when Codex Sandbox credential sync is enabled) read the configured local credential file. The
Sandbox Bearer token is bound to the configured Sandbox server origin and is cleared/ignored if the
server origin changes.

If no Sandbox server URL is configured, Sandbox tools are not registered and no Sandbox requests are
made.

## Page access, screenshots, and URL sanitization

Host access (`<all_urls>`) supports user-triggered screenshots, region/selection translation, and
reviewed browser agent operations on user-opened HTTP(S) tabs. Browser automation and network
inspection attach Chrome DevTools Protocol (CDP) to the target tab, which displays Chrome's standard
debugger banner. Browser-internal pages, extension pages, DevTools, local files, credential-bearing
URLs, and unsupported schemes are rejected.

- Viewport or region screenshots enter a model request only after the user captures and sends them.
- Agent screenshots enter a model request only when the model explicitly calls the screenshot tool;
  extension overlays are hidden during capture and restored afterward.
- Before browser tool outputs reach the model (including tab listings, action receipts, and network
  records), URLs are sanitized to strip embedded credentials (`user:pass@`), strip URL fragments
  (`#...`), and redact sensitive query parameter values.

## Network capture

Network capture starts only after the agent explicitly invokes `network.capture` with `action: "start"`,
records future traffic only, and never refreshes a page implicitly. Capture buffers are kept strictly
in memory, scoped to one tab and debugger attachment, and capped at 500 entries. Calling
`network.capture` with `action: "stop"` freezes the snapshot for read-only inspection via
`network.list` and `network.get`; the frozen in-memory snapshot is retained until replaced by a new
`start`, tab/debugger detach, or service worker termination.

- `network.list` may include bounded, sanitized UTF-8 request-body previews (up to 2 KB per entry
  and per list page) when JSON/text post data is available.
- `network.get` fetches bounded, sanitized request and/or response bodies via CDP (up to 64 KB per
  body, 80 KB total per call) only when explicitly requested by `includeRequestBody` or
  `includeResponseBody`.
- `Cookie`, `Set-Cookie`, `Authorization`, and equivalent sensitive headers, URL credentials/fragments,
  sensitive query parameters, and sensitive JSON fields are removed or redacted. Binary, unavailable,
  invalid, and oversized bodies are marked rather than exposed.

## Data not collected

ChatBrowserX contains no Tavily integration, voice input, speech recognition, audio/microphone/tab
recording, desktop capture, printing, raw-CDP or arbitrary-JavaScript model tool, cloud task sync,
telemetry pipeline, or advertising tracker.
