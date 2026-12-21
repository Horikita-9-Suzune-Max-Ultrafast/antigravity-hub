# Context Cache Protocol

Use the `context-cache-server` slim tools intentionally without bloating context:

- `ctx_open_monitor`: Open the native Context & Telemetry console in the side pane when the user asks to inspect context usage, TPS, cache hit rate, or cross-session memory (pass current `conversationId` and `projectDir` when known).
- `ctx_brief`: Fetch the `<500` token project brief on demand if needed mid-session.
- `ctx_save`: Manual/opt-in only. In default slim/standalone-monitor mode, do NOT proactively call `ctx_save` automatically; only persist `decision`, `working_state`, `architecture`, or `pitfall` entries when the user explicitly requests saving memory or enables legacy plugin write workflows (secrets are auto-redacted; never write raw keys).
- `ctx_search`: Query cross-session project memory via FTS5 before repeating solved investigations.
- `ctx_doctor`: Run diagnostics or `--repair` if hooks, index sync, or telemetry report anomalies.

Never write plugin cache files inside the target business repository; all truth sources live in `%USERPROFILE%\.context-cache`.
