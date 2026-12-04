# Changelog

[简体中文](CHANGELOG.zh_CN.md)

This project follows the [Keep a Changelog](https://keepachangelog.com/) format.

## [Unreleased]

### Fixed

- **Outbound messages rejected before dispatch are now safely retryable.** When `sendMessage` receives an HTTP 200 with a non-zero `ret` and no `message_id`, the platform never started a recipient-visible send, so the plugin now throws `PlatformMessageNotDispatchedError` (retryable) instead of a plain `Error` when running on OpenClaw >= 2026.8.1. This lets the persistent delivery queue record a deterministic "not sent" outcome and cleanly retry after the context token refreshes, instead of leaving an ambiguous orphan entry that recovery refuses to blind-replay (observed for `ret=-2 prepare failed` / `errcode=-14 session timeout`). On older hosts (the declared `>=2026.5.12` floor) it falls back to the previous plain-`Error` behavior, so there is no regression. Adds unit tests for both paths.

## [3.0.0-beta-1] - 2026-11-20

### 修复

- **工具进度空响应与熔断：** 发送接口返回 HTTP 200 和空白响应体时提供明确错误信息；工具进度连续发送失败三次后，停止当前 run 的后续工具进度发送，普通文本回复不受影响。保留 HJXArthurAtlas 在 #393 中的原始提交，感谢其贡献（#392）。
- **已排队工具进度的熔断检查：** 在实际发送前再次检查熔断状态，丢弃熔断前已入队的剩余工具事件；补充十事件积压、失败计数重置、run 隔离、取消、结束排空、日志数量和文本发送的回归测试，并修正原测试被结束状态遮蔽的问题。

## [3.0.0-beta-0] - 2026-11-09

### Added

- **Inbound message batching (opt-in):** With `messages.inbound.byChannel.openclaw-weixin` (or `messages.inbound.debounceMs`) set, multi-image sends and messages that arrive while a reply is running are merged into a single turn per sender, with every attachment downloaded. Slash commands stay separate. Disabled by default (#359).

### Changed

- **引用附件失败不再中断新消息：** 优先复用本地引用附件；旧附件下载失败时标记不可用，继续处理当前消息，不将其计为整条请求失败。主动取消仍立即停止处理。
- **隔离合并批次内的消息失败：** 按原始消息分别准备附件，只合并准备成功的消息；单条失败不会连带跳过其他正常消息，收件记录分别更新，失败提示沿用显式开启开关。
- **停止与重载恢复待处理消息：** 将原始消息与轮询游标一起原子保存；取消时停止队列派发并等待收尾，重启恢复尚未执行的消息。已开始执行的任务保留中断记录、不自动重跑；落盘失败时停止账号处理，防止推进游标后丢失消息。
- **失败提示改为显式开启：** `channels.openclaw-weixin.errorNotices` 默认关闭，只有显式开启才创建提示，本版本提示在恢复发送前再次检查开关；历史无标记队列的限制见 README。日志和同批次其他消息的处理继续保留。
- **媒体下载时限可配置：** `channels.openclaw-weixin.mediaDownload.timeoutMs` 默认 `0`，不限制总时长；`idleTimeoutMs` 默认 `30000`，按响应头及非空数据重置停滞计时，保留主动取消能力。
- **修复多附件顺序与缓存：** 按原始消息及附件顺序下载，分别缓存每条原消息的正文与全部附件；保护处理中的受管文件，避免缓存清理提前删除附件，结束、失败或取消后释放保护。

- **Inbound access follows the scanned account owner:** Messages are admitted by comparing `from_user_id` with the `userId` saved at QR login. OpenClaw `allowFrom` files and SQLite pairing entries are not consulted. When no owner is stored, ordinary messages still pass and slash commands stay unauthorized.
- **Bind QR can force the phone PIN:** A normal `get_bot_qrcode` omits `bot_spam_business_data`. `channels.openclaw-weixin.verifyPin: true` or `OPENCLAW_WEIXIN_VERIFY_PIN=1` sends it as the standard base64 of `{"verify_pin":1}` (`eyJ2ZXJpZnlfcGluIjoxfQ==`). Later plugin fields are added to that JSON before encoding.
- **Bind-owner prompt is opt-in:** `channels.openclaw-weixin.promptBindOwner` defaults to off. Login then shows the bot bind QR immediately, with no prompt and no real-name credential. Set it to `true` to ask: Enter or Y binds the operator's own bot, and N completes real-name authorization before the bind QR.
- **Self-bind skips the real-name credential:** Choosing the operator's own WeChat ClawBot no longer calls `get_auth_url`, and the bind QR request no longer includes `bot_spam_ticket`. Binding someone else's bot still waits for real-name authorization and sends the ticket.

## [3.0.0-dev-001] - 2026-10-14

### Added

- **Real-name credential before bind:** Fetch a `bot_spam_ticket` before requesting the bind QR code. The terminal asks whether this OpenClaw connects to the operator's own WeChat ClawBot; self-bind skips the real-name QR, while binding someone else's bot waits for real-name authorization. Any QR status containing `need_verifycode` still asks for the digits shown on the phone.

## [2.4.10] - 2026-10-10

### 修复

- **OpenClaw 2026.10 插件兼容性：** 更新消息入口授权、输入状态回调、临时目录与配置修改所用的 Plugin SDK 接口，修复新版 OpenClaw 无法加载微信插件的问题，并保留对旧版稳定版的兼容（#338）。
- **配对数据读取：** 移除没有生产调用者的配对文件写入器及旧锁依赖，保留配对读取与账号清理行为；补充读取缺失或损坏文件时不写回文件的校验（#271，感谢 @steipete）。

## [2.4.9] - 2026-09-17

### Fixed

- **OpenClaw 2026.9.x inbound-reply compatibility:** Bind the low-level `dispatchReplyFromConfig` call to the Gateway-published model runtime, fixing lost Weixin inbound messages caused by `PreparedModelCatalogConfigReplacedError` (#311, #312; solution inspired by #313 from @yuzheng14).

## [2.4.9-beta.0] - 2026-09-08

### Added

- **Quote reconstruction for newer WeChat clients:** Losslessly parse message IDs and resolve ID-only `svr_id` text and partial quotes through a per-account, per-conversation SQLite side store. Inbound images, video, voice, and attachments can be retained in plugin-owned OpenClaw managed storage with time, count, byte-budget, and single-file eviction limits. Restored attachments include tool-access hints so agents can locate and read the file when automatic extraction fails.
- **Compatible degradation:** Disable quote caching when `node:sqlite` is unavailable or `quoteCache.enabled=false`, with no in-memory fallback. Cache failures never interrupt normal message delivery.
- **Developer documentation:** Add general development and CI guidance, plus design and verification notes for the local quote cache.

### Changed

- **Node.js runtime baseline:** Require Node.js `>=22.13.0` so the built-in `node:sqlite` API is available without an experimental flag. Development validation targets OpenClaw `2026.8.1`; the declared runtime peer minimum remains `>=2026.5.12`.

## [2.4.7] - 2026-08-31

### Fixed

- **OpenClaw 2026.8.1 Plugin SDK compatibility:** Import `createTypingCallbacks` from `openclaw/plugin-sdk/channel-message` instead of the removed `openclaw/plugin-sdk/channel-runtime` compatibility subpath. The replacement remains compatible with the declared minimum host version, OpenClaw 2026.5.12.

## [2.4.6] - 2026-06-22

### Added

- **`classifyFetchError` — network error classification:** New `classifyFetchError` utility in `src/api/api.ts` classifies fetch-level errors into `dns` / `tcp` / `tls` / `timeout` / `unknown`. `apiGetFetch` and `apiPostFetch` now log structured error details (type, description, code) on failure, making network troubleshooting significantly easier. Includes full test coverage for ENOTFOUND, ECONNREFUSED, ETIMEDOUT, SSL/TLS, AbortError, and more.
- **`sendMessage` response validation:** `sendMessage` now parses the server response (`SendMessageResp` with `ret` / `errmsg`) and throws on non-zero `ret`, preventing silent delivery failures.

### Changed

- **`SESSION_EXPIRED_ERRCODE` → `STALE_TOKEN_ERRCODE`:** Renamed in `src/api/session-guard.ts` to more accurately describe the token-stale condition (the error code -14 indicates a stale/expired token, not a session expiry). All references in `monitor.ts` and tests updated.
- **Error logging improvements:**
  - `getUpdates` errors in `monitor.ts` now include `classifyFetchError` classification (type, description, code).
  - Removed duplicate `errLog` lines in `monitor.ts`; only `aLog.error` remains.
  - CDN upload failure logs (`cdn-upload.ts`) now include redacted URL and error cause.
  - `downloadRemoteImageToTemp` (`upload.ts`) now logs detailed fetch network errors with cause.
  - API GET/POST fetch failures (`api.ts`) now log redacted URL, timeout, and error classification.
- **Minimum host version bumped:** `peerDependencies.openclaw` and `install.minHostVersion` raised from `>=2026.3.22` to `>=2026.5.12`.

### Added (Dev/Engineering)

- **`outbound-hooks.test.ts`:** New test file covering `applyWeixinMessageSendingHook` (no hooks, content modification, cancellation, error recovery) and `emitWeixinMessageSent` (no hooks, success, failure with fire-and-forget) scenarios.

### Fixed

- **`pairing.test.ts` mock path:** `vi.mock` target corrected from `"openclaw/plugin-sdk"` to `"openclaw/plugin-sdk/infra-runtime"`.
- **`api.test.ts` sendMessage mock response:** Success test case mock now returns `"{}"` instead of `""`, matching the updated `sendMessage` logic that parses the response body.

## [2.4.4] - 2026-05-22

### Added

- **Tool-call progress messages:** `WeixinReplyProgressSender` sends `TOOL_CALL_START` / `TOOL_CALL_RESULT` progress messages when the model executes tools. Configurable via the `replyProgressMessages` channel option (default: `true`).
- **Abort signal support for in-flight requests:** `apiPostFetch` / `getUpdates` now accept an external `AbortSignal`. When the gateway stops or hot-reloads a channel, the in-flight long-poll is cancelled immediately instead of waiting for the server-side timeout.

## [2.4.3] - 2026-05-08

### Fixed

- **`iLink-App-Id` / `iLink-App-ClientVersion` headers were empty / `0` in production.** `readPackageJson` resolved `package.json` via a fixed `../../` from `import.meta.url`, but the TypeScript build (with `index.ts` plus `src/**/*.ts` in `tsconfig.include`) emits `dist/src/api/api.js` (extra `src/` segment), so the resolved path landed on the non-existent `dist/package.json` and the catch returned `{}`. Replaced with a walk-up that searches for the plugin's own `package.json` (validated by `name` containing `openclaw-weixin` or by the presence of `ilink_appid`), tolerating both dev (`src/api/`) and built (`dist/src/api/`) layouts. Adds tests in `src/api/api.test.ts` covering the compiled layout, dev layout, nested `node_modules/<dep>/package.json` shadowing, missing manifest, and malformed manifest.
- **`openclaw channels login` exited non-zero when the bot was already bound to this OpenClaw**, which caused automated installers (e.g. `openclaw-weixin-installer`) to report a misleading "首次连接未完成" message and continue past a successful state. The QR poller now returns `alreadyConnected: true` for the server's `binded_redirect` status, and `auth.login` in `channel.ts` treats it as a successful no-op (no save, no throw) so the CLI exits cleanly.

## [2.4.2] - 2026-05-07

### Fixed

- **Node 24 / undici compatibility — `TypeError: fetch failed` on every request.** Drop the manually-set `Content-Length` header from `buildHeaders`. The bundled undici in Node 24 rejects pre-set `Content-Length` with `UND_ERR_INVALID_ARG: invalid content-length header`, breaking all CGI calls. Letting `fetch` compute it from the request body restores network calls on Node 24.
- **OpenClaw ≥ 2026.5.x — Weixin runtime initialization timeout restart loop.** Replace the module-scope `pluginRuntime` global (and remove `src/runtime.ts` along with it) with the `ctx.channelRuntime` injected by the gateway per call. The previous global was set during plugin registration, but newer hosts inject a per-call runtime surface, so the global was missing/stale at startup and the channel kept timing out and restarting.

### Removed

- **Dead scripts and shims:** `scripts/test-full-upload.ts` / `scripts/test-upload-url.ts` debug scripts and the unused legacy `index.ts` re-exports. No behavior change for consumers.

## [2.4.1] - 2026-05-04

### Added

- **Ship compiled runtime in the npm tarball:** `dist/` is added to `files` and `package.json#openclaw.runtimeExtensions` is set to `["./dist/index.js"]`. The host loads the prebuilt JS entry directly instead of relying on source-only TypeScript at install time, which avoids the `requires compiled runtime output for TypeScript entry index.ts` error on stricter host versions.
- **`openclaw.plugin.json` channel config:** Declare `channels` and `channelConfigs` in `openclaw.plugin.json` so newer hosts (≥ 2026.4.x) can render the channel selection UI without falling back to `package.json#openclaw`.

## [2.3.1] - 2026-04-28

### Added

- **`bot_agent` request field:** Outgoing CGI requests now carry an upstream-app-supplied `bot_agent` (UA-style `name/version (comment)` grammar, multi-product allowed). Configurable per upstream app via channel config and sanitized by `sanitizeBotAgent` in `src/api/api.ts`; falls back to `OpenClaw` when missing or invalid.
- **`local_token_list` on QR fetch:** `fetchQRCode` now posts the most recent local `bot_token`s (up to 10), enabling the server to recognize already-bound bots and reply with `binded_redirect` instead of issuing a duplicate session.
- **Pair-code login flow:** Support entering a pair-code (`verify_code`) when the QR scan triggers a server-side challenge; `waitForWeixinLogin` handles `need_verifycode` / `verify_code_blocked` states with a stdin prompt and bounded retries.
- **`binded_redirect` handling:** New status branch in QR polling that prints `✅ 已连接过此 OpenClaw，无需重复连接。` and returns gracefully when the scanned bot is already bound to this OpenClaw.
- **Connection status notify (start/stop):** Emit `notifyStart` from `gateway.startAccount` (after the provider is announced) and `notifyStop` from a new `gateway.stopAccount` hook, so the upstream Weixin server can reconcile per-account online state.

### Changed

- **QR login UX:** Reword the QR/scan prompts and remove the client-side timeout from `fetchQRCode` / `startWeixinLoginWithQr` — only server / stack limits now bound the long-poll.

## [2.1.10] - 2026-04-24

### Added

- **Connection status notify (start/stop) — initial introduction:** `notifyStart` on account startup and `notifyStop` on shutdown via the new `gateway.stopAccount` hook. (Carried into the 2.3.x line as well.)

## [2.1.9] - 2026-04-20

### Added

- **Outbound hook support:** Add `message_sending` (pre-send interception/modification) and `message_sent` (post-send notification) hook integration for all outbound paths — `sendText`, `sendMedia`, and the inbound-reply `deliver` in `process-message`. Hook logic is extracted into a shared `src/messaging/outbound-hooks.ts` module.

### Changed

- **Cleanup:** Remove unused `mediaUrl` parameter from `sendWeixinOutbound` signature.

## [2.1.8] - 2026-04-07

### Changed

- **Markdown filter:** `StreamingMarkdownFilter` now preserves more Markdown constructs in outbound text.

## [2.1.7] - 2026-04-07

### Fixed

- **Plugin registration re-entrance:** Lazy-import `monitorWeixinProvider` inside `startAccount` in `channel.ts` to avoid pulling in the monitor → process-message → command-auth chain at plugin registration time, which could re-enter the plugin/provider registry before the account starts.
- **Initialization side effect:** Lazy-import `resolveSenderCommandAuthorizationWithRuntime` / `resolveDirectDmAuthorizationOutcome` in `process-message.ts` to prevent `ensureContextWindowCacheLoaded` from being triggered during module initialization, which caused `loadOpenClawPlugins` re-entrance.

### Changed

- **Tool-call outbound path:** `sendWeixinOutbound` now applies `StreamingMarkdownFilter` to the outbound text, consistent with the model-output path in `process-message`.

## [2.1.4] - 2026-04-03

### Changed

- **QR login:** Remove client-side timeout for `get_bot_qrcode`; the request is no longer aborted on a fixed deadline (server / stack limits still apply).

## [2.1.3] - 2026-04-02

### Added

- **`StreamingMarkdownFilter`** (`src/messaging/markdown-filter.ts`): outbound text no longer runs through whole-string `markdownToPlainText` stripping; a streaming character filter replaces it, so Markdown goes from **effectively unsupported** to **partially supported**.

### Changed

- **Outbound text path:** `process-message` uses `StreamingMarkdownFilter` (`feed` / `flush`) per deliver chunk instead of `markdownToPlainText`.

### Removed

- **`markdownToPlainText`** from `src/messaging/send.ts` (and its tests from `send.test.ts`); coverage moves to `markdown-filter.test.ts`.

## [2.1.2] - 2026-04-02

### Changed

- **Config reload after login:** On each successful Weixin login, bump `channels.openclaw-weixin.channelConfigUpdatedAt` (ISO 8601) in `openclaw.json` so the gateway reloads config from disk, instead of writing an empty `accounts: {}` placeholder.
- **QR login:** Increase client timeout for `get_bot_qrcode` from 5s to 10s.
- **Docs:** Uninstall instructions now use `openclaw plugins uninstall @tencent-weixin/openclaw-weixin` (aligned with the plugins CLI).
- **Logging:** `debug-check` log line no longer includes `stateDir` / `OPENCLAW_STATE_DIR`.

### Removed

- **`openclaw-weixin` CLI subcommands** (`src/weixin-cli.ts` and registration in `index.ts`). Use the host `openclaw plugins uninstall …` flow instead.

### Fixed

- Resolves the **dangerous code pattern** warning when installing the plugin on **OpenClaw 2026.3.31+** (host plugin install / static checks).
