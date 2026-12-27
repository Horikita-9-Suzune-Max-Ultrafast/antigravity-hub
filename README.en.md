# Antigravity Hub

[简体中文](./README.md) | **English**

**Modular Native Control Center (MCP App & Unified `hub-daemon` Core) for Google Antigravity: 3 Zero-Tamper Core Modules (Context Monitor & Vault / Local Code Review / Ecosystem Governance) + Pluggable Module Manager + Optional Local Wallpaper (Client Localization Isolated, Off by Default)**

[![Version: v2.1.1](https://img.shields.io/badge/Version-v2.1.1-0ea5e9.svg)](https://github.com/Horikita-9-Suzune-Max-Ultrafast/antigravity-hub/releases/tag/v2.1.1)
[![GitHub Downloads](https://img.shields.io/github/downloads/Horikita-9-Suzune-Max-Ultrafast/antigravity-hub/total?color=2563eb&label=Downloads)](https://github.com/Horikita-9-Suzune-Max-Ultrafast/antigravity-hub/releases)
[![Antigravity 2.39.0 Update Verified](https://img.shields.io/badge/Antigravity%202.39.0-Update%20Verified-10b981.svg)](#battle-tested-official-update-survival-proof)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24-339933.svg)](https://nodejs.org/)
[![Zero Runtime Deps](https://img.shields.io/badge/Runtime%20Deps-0-brightgreen.svg)](#architecture--design-principles)

> **Core Commitments**: **0 LLM tokens** consumed by live monitoring & UI ｜ **Zero files written** inside your business repositories ｜ **Zero runtime dependencies** (no `node_modules`) ｜ **Battle-tested through live official Antigravity updates with zero data loss & one-click rollback**

> [!WARNING]
> **Client Mods (Local Wallpaper) Risk Notice & Pure Isolation of Client Localization**:
> - Because Antigravity now ships official Simplified Chinese UI, client localization is **strictly isolated and disabled in `v2.0.0`** across config, runtime bundles, CLI, MCP tools, and UI (`src/core/i18n/` is preserved inert on disk and never interferes with official UI or native menus). Only read-only `status` inspection and one-click lossless **Restore Original** for historical `app.asar` patches remain active.
> - Optional **Local Wallpaper** remains disabled and hidden by default; enabling it injects into `resources/app.asar`, breaking file integrity and code signatures with potential risks of **account risk-control, rate-limiting, or auto-update failures**. Explicit confirmation is required before enabling.
> - Antigravity Hub's own console supports **Chinese & English natively**, so keeping Client Mods off never affects Context Monitor, Code Review, Governance, or Vault.
> - If you previously patched `app.asar`, **One-Click Restore Original remains available at all times** to revert cleanly to the unmodified official client.

---

## Quick Navigation

- [Module Architecture at a Glance (3 Core + 1 Optional Client Mods)](#module-architecture-at-a-glance)
- [Battle-Tested: Official Update Survival Proof](#battle-tested-official-update-survival-proof)
- [What's New in v2.1.1 & Previous Releases](#whats-new-in-v211--previous-releases)
- [Quick Start (3-Step Prebuilt Bundle)](#quick-start)
- [Key Features](#key-features)
- [Architecture & Design Principles](#architecture--design-principles)
- [CLI Usage](#cli-usage)
- [Upgrading, Uninstalling & Rollback](#upgrading-uninstalling--rollback)
- [FAQ](#faq)
- [Repository Structure](#repository-structure)

---

## Module Architecture at a Glance

**Antigravity Hub v2.1.1** is powered by a unified `hub-daemon` monitoring core and `Module Registry`—showing zero-tamper core modules by default (`56px` left icon rail on wide viewports, compact top switcher on narrow panes), with live module toggling in **Settings → Module Manager** (no restart, zero data deletion), **instant zh-CN / English switching**, and an opt-in **Experimental Cross-Session Auto-Relay** hook (off by default, auto-hidden when inactive, with soft/hard/emergency thresholds and checkpoint-based continuation).

| Module | Tier & Default | Pain Point Solved | Core Capabilities |
| :--- | :--- | :--- | :--- |
| **1. Context Monitor & Vault**<br>`monitor` | Core (always on) | Slow turns, prefix-cache drops, opaque context bloat, missing cumulative usage overview | 6-category context breakdown (Mounted Assets default-collapsed with quick Governance jump), **Cross-Session Cumulative Usage Stats**, click-through Asset Inspector, one-click Alert jump, main/sub-agent Decode TPS & TTFT, Win32 120fps Orb & Mini Bar, 3-source Handoff Capsule |
| **2. Local Code Review**<br>`review` | Optional (ON) | Missing hardcoded secrets/conflicts/empty catches, tedious manual lint/test, AI review polluting chat | Zero-dep Git diff parser, **8 millisecond L1 static security rules**, whitelisted native project gates, **L2 isolated subagent review & one-click fix prompt**, persistent ignores & 20-report history |
| **3. Ecosystem & Harness Governance**<br>`governance` | Optional (ON) | Too many plugins/MCPs bloating sessions; manual toggling risks disabling essentials | **3 streamlined tabs** (`Overview / Assets[Plugins & MCP + P1–P4 Stack] / Profiles & Snapshots`), 4-pillar continuous scoring, offline 3-in-1 linter, multi-signal profiles, immutable snapshots & CLI rollback |
| **4. Client Mods**<br>`clientMods` | High-risk optional (OFF & hidden) | Using optional local wallpapers or restoring historical `app.asar` patches cleanly | Focused **2 sub-tabs** (`Runtime & Restore / Wallpaper`); client localization is strictly isolated/disabled in `v2.0.0`; unified risk acknowledgment for wallpapers & always-available one-click Restore Original escape hatch |

---

## Battle-Tested: Official Update Survival Proof

The biggest fear with any client-enhancing plugin is simple: **"Will the next official Antigravity update lock the installer, break my IDE, wipe my data, or restore a stale backup?"**

We intentionally ran live, in-place official upgrades through **Antigravity `2.35.1` → `2.35.2` → `2.36.0` → `2.38.0` → `2.39.0`** (Electron `44.9.1`) with **no pre-uninstall and no pre-restore**, and audited all 6 anti-fragility guarantees end to end:

| Anti-Fragility Check | Result | Verified Runtime Behavior |
| :--- | :---: | :--- |
| **1. Zero Installer Locks & Zero Orphan Processes** | **PASS** | Official updater cleanly overwrote `app.asar` and cold-started on `v2.39.0` (zero file-lock errors or blank screens); old host processes exited cleanly, leaving exactly one healthy `language_server` (`2.39.0`) → MCP Server → Win32 native WebView2 floating host tree |
| **2. 100% External Truth-Source Retention** | **PASS** | Verified item-by-item post-upgrade: Vault memories (430/430 unique IDs), deduplicated SQLite call index (7,751/7,751), user config & model parameters, 1,972 active dictionary entries, 9 Prompt Presets, and the local wallpaper library (5 images) & rotation schedule all survived with zero loss |
| **3. Automatic Clean `.bak` Refresh & Anti-Downgrade** | **PASS** | Post-upgrade detection accurately identified `unpatched` + true `2.39.0` `app.asar` version and blocked stale-backup downgrade; isolated E2E apply/restore on the real `2.39.0` `app.asar` verified 5/5 `dist/menu.js` label coverage, `dist/preload.js` three-layer WCV `isBareBrowserHoleAtDip` + `--background` compatibility, syntax-clean injection, and byte-identical one-click restore |
| **4. Automatic Wallpaper Recovery (Zero Re-Setup)** | **PASS** | Because the wallpaper engine adds zero new ASAR injection points and matches `2.39.0` WCV hole rules (`pointer-events: none` + `clip-path` masking), the existing library, rotation schedule, and visual parameters return automatically |
| **5. Hooks, Transcript & Native DB Compatibility** | **PASS** | `SessionStart` brief injection, `PreInvocation`/`PostInvocation` (native `renderInfo.markdown`, zero panics), `Stop` checkpoints, `transcript.jsonl`, and native `conversations/<id>.db` (nanosecond TTFT, Decode TPS & thinking/content token split) worked out of the box; `ctx_doctor` reported `HEALTHY (v1.7.3)`, `0` schema drift, circuit breaker `CLOSED (0/3)`, and zero `language_server.log` panics |
| **6. Ecosystem Governance, Live MCP & Regression Suite** | **PASS** | Ecosystem governance scored `95/100` (Grade A, 0 errors, 0 secrets), all 17 live MCP tool actions and 3 single-file UI resources passed on `2.39.0`, and all **118 automated tests** across 25 test files passed |

> Even if a future Antigravity release changes internal hook schemas, hooks fail open with `{}`, record redacted entries to `schema-drift.jsonl`, and trip the 3-strike circuit breaker so your conversations are never blocked. Running `ctx doctor --repair` rebuilds the SQLite index and resets state losslessly.

---

## What's New in v2.1.1 & Previous Releases

- **v2.1.1 Auto-Relay Safety Hardening, Model Limit Alignment & Circuit-Breaker Deduplication**:
  - **Concurrency Locking & Crash-Safe Relay Recovery**: Added SQLite exclusive mutexes (`.lock.mutex`) for relay state writes and launch guards to eliminate multi-process stale-lock races; upgraded `saveRelayState` to delta-merge fields while locking `optedOut / noWrites / noNew / planning / singleAgentOnly` invariants; enforced strict trusted receipt validation (`antigravity-hub-relay-v1` + `relayNonce` + non-placeholder `childConversationId`), response-body timeouts, and blind-retry prevention.
  - **512K Limit Alignment for `claude-opus-5-5` & Anti-Spam Termination**: Aligned `claude-opus-5-5` / `claude-opus-5` / `claude-opus-5.5` default context limits to `512K` (with hyphenated pricing keys) to prevent false `>100%` over-limit trips on model switch; added dual idempotent deduplication (`stepIndex:userStepIndex` + transcript tail inspection) across `PreInvocation` hard-terminate and post-relay block paths so restart re-entries never spam repeated red error rows.
  - **Strict Settings Validation & Canonical Packaging**: Enforced strict boolean validation and `409 EXTERNAL_RELAY_HOOK_DETECTED` conflict guards in `app_config_manage`; fixed PowerShell single-quote escaping in release packagers and normalized shipped `hooks.json` to canonical LF for byte-identical `ON → OFF` round-trips.

- **v2.1.0 Experimental Built-In Cross-Session Auto-Relay & Smart UI Auto-Hide**:
  - **Opt-In Built-In Cross-Session Auto-Relay (Off by Default, Zero Overhead)**: Added `src/core/relay/*` and `src/adapters/antigravity/relay-{hook,launcher}.mjs`, composed orthogonally in plugin `hooks.json` with read-only detection of external global `~/.gemini/config/hooks.json` relay hooks to avoid double-firing; supports soft/hard/emergency thresholds, 2-turn model-switch checkpoint grace, hop limits, and zh-CN / English handoff instructions.
  - **Zero-Noise UI Auto-Hide**: Automatically hides `72/84/91%` progress ticks and the Stats relay chain card when neither built-in nor external relay data is active; added an opt-in Experimental Auto-Relay card in Settings with explicit risk warnings.

- **v2.0.0 Unified `hub-daemon` Core, Workbench Polish & Pure Isolation of Client Localization**:
  - **Unified `hub-daemon` Core & Standalone Desktop Supervisor (R2 Architecture)**: Both the MCP App side pane and the Win32 native floating window share one single-writer `hub-daemon` (fail-closed token ACL, per-field CAS prefs sync, SQLite v2 cache, and zero-byte pricing recompute), eliminating multi-view races and redundant scans; supports standalone desktop monitoring via `antigravity-hub` / `npm run monitor`.
  - **Workbench Layout Fixes & Softened Visual System**: Resolved all 4 real-device layout/interaction issues—deterministic `@container` 2-row CSS Grid fallback for narrow Calls tables, de-nested Cost Breakdown modal with left-aligned session rows and fixed `PREFS_FIELD_SCOPE` CAS alias syncing for conversation jumps, zero-offset Estimated Cost KPI button alignment, and clear Model-Switch Simulator separation; unified concentric radii & hairline borders with zero `backdrop-filter` / zero idle rAF, plus targeted partial re-render with scroll-anchor preservation on Call-row expand/collapse.
  - **Pure Isolation of Client Localization**: Since Antigravity now offers official Simplified Chinese UI, client localization is locked off across config, compiled runtime bundles, CLI (`ctx i18n`), MCP tools, and UI (preserving `src/core/i18n/` inert on disk while keeping read-only `status` and lossless one-click `restore` for legacy patches); stripped `i18n-module.mjs` from the frontend bundle (`~614 KiB` single-file console).

- **v1.7.3 Antigravity `2.38.0` Breaking-Change Fixes & Prompt Presets Module**:
  - **Fixed `PostInvocation` Hook Panic on Antigravity `2.38.0`**: Migrated inline telemetry banners from `metadata.user_markdown` (which triggered `type mismatch: cannot convert string to message` in `hookcaller.go`) to the native proto field `renderInfo.markdown`, verified with zero panics in live `language_server.log`.
  - **Zero-Drift Hook Schema & Doctor Self-Healing**: Adopted all new `2.38.0` `HookArgsCommon` fields (`rootConversationId`, `parentConversationId`, `executionId`, `agentName`, `isBattleMode`, `callerContext`, `trajectorySource`, `invokedBy`); `doctor --repair` prunes already-resolved historical drift entries; scoped Stop checkpoint IDs by `${projectId}:${conversationId}` and aligned Doctor checks on unique memory IDs.
  - **Audit Monitor Log-Silence Detection & Manifest Compliance**: Detects when `language_server.log` no longer emits `LLM Monitor` debug lines on Antigravity `2.38+` and surfaces a clear UI notice while preserving historical stats; trimmed `plugin.json` `suggestedPrompts` to 3 items to eliminate host truncation warnings.
  - **Client Mods `2.38.0` Top-Menu Localization & WCV Hole Masking**: Added non-destructive `Menu.setApplicationMenu` / `Menu.getApplicationMenu` cloning localization so `dist/menu.js` async English `'File'` lookups keep working; updated wallpaper engine to respect `--background` CSS variables and mask active `[data-browser-hole]` regions via `clip-path: polygon(evenodd, ...)`.
  - **New Pluggable Prompt Presets Module**: Reusable prompt templates with variable substitution, standalone side pane & console UI, MCP tools, and `ctx prompts` CLI; **117 automated tests across 25 test files passing**.

- **v1.7.2 Hotfix (Custom Select Async Dispatch & Startup Wallpaper Rotation)**:
  - **Fixed Broken Module Custom Selects (#3)**: Converted the global `handleSelectPick` dispatcher to serial `async/await` so `async` module handlers returning a `Promise<false>` no longer short-circuit downstream `i18n` and `appearance` selects, and immediately closes open menus on pick.
  - **Fixed "Random on Startup" Wallpaper Rotation Never Switching (#4)**: Added `cfgInitialized` state tracking in the renderer wallpaper engine to distinguish cold-start initialization from runtime manual selection (preventing `startupPickedPath` from being locked to the active wallpaper on boot), and excluded `activeWallpaperPath` in `pickFromPool()` when alternatives exist.

- **v1.7.1 Full Floating-Window State Persistence & Flush Edge-Docking**:
  - **Per-Mode Positions & Complete Startup Restore**: Unified launch options across startup auto-launch, manual popout, and plugin relaunch—faithfully restoring window mode (`Console / MiniBar / Orb`), shared logical width & expanded height, separate per-mode positions (`position / miniBarPosition / orbPosition`), pin (`alwaysOnTop`), and maximized state.
  - **Zero-Offset Edge Docking, Per-Monitor DPI & Authoritative Close-Flush**: Initializes geometry directly for the target mode with `margin = 0` (preserving flush top `y = 0` / bottom / side docking while safely clamping disconnected monitors back into view); computes startup size from the target monitor's actual DPI via `MonitorFromPoint + GetDpiForMonitor`; streams `STATE:{...}` over the Win32 host stdout pipe with immediate close-time flush so no last-second drag or mode switch is lost.

- **v1.7.0 Modular Consolidation & Pluggable Module Manager**:
  - **Cleaner Default Topology (3 Zero-Tamper Core + 1 Optional Client Mods)**: Default navigation focuses purely on `Monitor / Review / Governance` (zero client binary modification); merges the shared-`app.asar` **Localization** and **Local Wallpaper** modules into a single default-hidden **Client Mods (`clientMods`)** module with 3 decoupled sub-tabs (`Runtime / Localization / Wallpaper`) and independent `translationEnabled` control (allowing wallpaper-only mode).
  - **Live Module Manager & Residual Patch Escape Hatch**: Added a top-level **Module Manager** section in Settings to toggle `Review / Governance / Client Mods` live without restarting or deleting data; surfaces a one-click Restore Original escape bar whenever a residual `app.asar` patch is detected while `clientMods` is off; added `ctx modules` CLI and lossless `v2 → v3` config migration with legacy `i18n`/`appearance` route aliases.
  - **3-Tab Governance, Cleaner Context & Modular UI Build**: Consolidated Governance's `Plugins/MCP` and `Effective Stack` into one `Assets` tab (3 tabs total); defaulted Context's `Mounted Assets` card to collapsed with a quick Governance jump; split the 144 KB monolithic `index.html` into 6 per-module partials backed by a shared `module-registry.mjs`, and removed dormant `quota` dead code & unused tools.

- **Gemini 512K Default Context Window & Model/Parameter Editor Modal (v1.6.1)**: Adjusted default Gemini context window to `512K` to match Antigravity's observed auto-compact threshold (added `gemini-4-carbon` limits & pricing with lossless `v1 → v2` config migration preserving custom overrides); added a dual-entry **Model & Parameter Editor** modal (from the Context `used / limit` card and Settings) with one-click Gemini `256K / 512K / 1.00M` presets, per-model limit & custom prefix editing, alert threshold & FX tuning, and a visual pricing editor; added a `512K` simulator tier and UTF-8 / i18n trie bundling, slimming the single-file UI further to **`466.6 KiB`**.
- **New 5th Top-Level Module: Local Code Review (v1.6.0)**: Zero-dependency Git diff parser (`uncommitted / staged / last_commit / branch`, auto-folding lockfiles/dist/binaries); 8 millisecond L1 static security & quality rules (scanning added lines only); whitelisted native project gate detection & manual runner (`lint / typecheck / test / ruff / mypy / cargo / go vet`); L2 isolated subagent deep-review prompt builder, JSON report import, persistent ignores, 20-report history, and checkbox-driven targeted fix instructions.
- **Cross-Session Cumulative Usage Stats Tab (v1.6.0)**: Added a **Stats** tab (`Context / Calls / Stats / Vault`) backed by SQLite aggregation over all historical calls with `Today / 24h / 7d / 30d / All` time ranges and model filtering; displays cumulative Tokens (input / output / cache breakdown), total requests, timezone-aware `¥ CNY` / `$ USD` cost toggle, cache hit rate progress bar, weighted Decode TPS & average TTFT, and per-model breakdown.
- **Win32 Native 120fps Per-Pixel Alpha Orb, Shared-Anchor Morphing & Compiled `.exe` Cache (v1.6.0)**: Compiles and caches `floating-host-<hash>.exe` via built-in `.NET 4 csc.exe` (`< 5ms` cache hit); native 60–240Hz DWM drag & resize; minimizes into a crisp `WS_EX_LAYERED` + `UpdateLayeredWindow` 48px anti-aliased circular Orb with soft elevation shadow, live telemetry ring, and native right-click menu; Orb ↔ Mini Bar share one focal anchor with a continuous **220ms `cubic ease-out` Dynamic-Island pill morph & opacity crossfade**, shared width sync, and exact vertical centering across high-DPI scales.
- **4-Pillar Governance Scoring & Core Engine Performance Overhaul (v1.6.0)**: Unified `ecosystem-inventory.mjs` scanner (honoring plugin enabled state and splitting `eager` vs. `deferred` MCP tokens) with continuous 4-pillar health scoring; incremental byte-offset transcript parsing, 5×→1× Git subprocess convergence, `WeakMap` SQLite prepared-statement cache, and `rev` digest short-circuiting.
- **Zero-Zod -34% Bundle Diet & Unified Radix Visual System (v1.6.0 → v1.6.1)**: Replaced heavy SDK + `zod` with a lightweight native SEP-1865 MCP App bridge, slimming the single-file UI from `706 KiB` down to **`466.6 KiB`**; standardized on Radix UI Colors 12-step scales, 4 font sizes, and a unified KV countdown pill with clickable help popover; **86 automated tests passing**.

<details>
<summary><strong>Previous Highlights (v1.5.5)</strong></summary>

- **GPU 99% Spike Elimination & Instant Popout Close Sync (v1.5.5)**: Removed CSS `backdrop-filter`, infinite animations, forced `offsetWidth` reflows, and 5s bounds polling; gated 1s KV timer and added `lowPowerMode` for wallpapers.
- **Viewport-Clamped Floating Menus, Responsive Titlebar & Dynamic Calls Table (v1.5.5)**: Upgraded all popovers/menus to viewport `position: fixed` clamping and dynamic Calls table column allocation.
- **Native SQLite Nanosecond TTFT & Decode TPS Engine (v1.5.5)**: Added zero-dep read-only `native-step-metrics.mjs` extracting nanosecond TTFT, pure decode duration, and exact thinking/content token splits with Plan A fail-open fallback.
- **True `app.asar` Version Detection & Anti-Downgrade Guard (v1.5.5)**: Prioritizes `app.asar` `package.json` version and validates `.bak` backups on both apply and restore paths.
- **Atomic SQLite WAL Rebuild & Backend Security Hardening (v1.5.5)**: Transactional `rebuildIndex()` and constant-time `crypto.timingSafeEqual` popout token checks.

</details>

<details>
<summary><strong>Previous Highlights (v1.5.4)</strong></summary>

- **Click-Through Asset Inspector Modal (v1.5.4)**: Click any mounted rule, skill, or custom agent card to inspect its read-only redacted source (strict root whitelist + symlink protection + secret redaction, with copy-path and open-file actions). Click any MCP server to view its full tool breakdown table, per-tool token bar, and jump straight to Governance.
- **One-Click Alert Jump-to-Step (v1.5.4)**: Every alert row is clickable—clicking a cache-drop, low-TPS, or sub-agent alert collapses the banner, switches to **Calls**, scrolls directly to the offending step, expands its anatomy drawer, and pulses a highlight; high-context alerts jump directly to the breakdown section.
- **3-Source Auto-Aggregated Handoff Capsule (v1.5.4)**: Zero-token aggregation across Vault decisions, active `transcript.jsonl` (recent user requests, edited files, produced Artifacts), and live Git changes (`M`/`A`/`?`) + last 2 commits. Choose **Compact (500t) / Standard (1200t) / Full (2500t)** with live recalculation, inline editable Active Goal & Next Action, and per-item checkboxes.
- **Radix Mini Bar Chips & Unified Visual Polish (v1.5.3 → v1.5.4)**: Native Windows frameless floating window with startup auto-launch, follow-cursor FLIP drag reordering, and 5 length presets. Assigns light/dark-adaptive Radix UI Colors semantic chips to all 5 mini bar modules and eliminates all unstyled native `<button>` elements.
- **Focused Local Wallpaper Library (v1.5.4)**: Removed built-in gradient presets to keep the gallery clean; legacy configs pointing to removed preset IDs silently fall back to the first local wallpaper or disabled state with zero errors.

</details>

> [!NOTE]
> **Known Host Boundaries**
> - **Time-to-First-Token (TTFT) & Exact Thinking Split**: Since `v1.5.5`, Antigravity Hub reads nanosecond-level TTFT, pure Decode TPS, and self-verified thinking/content token splits read-only (`node:sqlite` `{ readOnly: true }`) from Antigravity's local `conversations/<id>.db`, automatically failing open to transcript + tool-execution stripping if the DB is unavailable or changes schema.
> - **Conversation Auto-Follow**: Whenever you start or send a message in any conversation, hooks immediately record the active session and all open monitors follow automatically along with the conversation's Git branch and vault. When passively browsing an older conversation without sending a message, picking it once in any monitor's dropdown syncs all open views.

---

## Quick Start

### Prerequisites
- **Node.js >= 24.0.0** (uses built-in `node:sqlite`; verify with `node -v`)
- **Git** (for read-only repository fingerprinting; non-Git folders also work smoothly)
- **Google Antigravity**

### Option A: Prebuilt Release Bundle (Recommended, 3 Steps, Zero `npm install`)

1. Download `context-cache-v2.1.1-plugin.zip` (readable `.mjs` source + pre-bundled single-file UI, zero `node_modules`) from [Releases](https://github.com/Horikita-9-Suzune-Max-Ultrafast/antigravity-hub/releases/latest).
2. Extract into `~/.gemini/config/plugins/` so `plugin.json` lives at `~/.gemini/config/plugins/context-cache/plugin.json`:
   - **Windows PowerShell**:
     ```powershell
     Expand-Archive -Path .\context-cache-v2.1.1-plugin.zip -DestinationPath "$env:USERPROFILE\.gemini\config\plugins" -Force
     ```
   - **macOS / Linux**:
     ```bash
     mkdir -p ~/.gemini/config/plugins
     unzip -o context-cache-v2.1.1-plugin.zip -d ~/.gemini/config/plugins
     ```
3. Antigravity discovers and loads the plugin automatically (no restart required):
   - **Left Sidebar**: Open **`Antigravity Hub`** for the full-page console;
   - **Right Aux Pane**: Open **`Antigravity Hub`** from the `+` menu for the compact side pane;
   - **Floating Window**: Click the popout icon in the Monitor toolbar (or enable auto-launch on startup in Settings).

### Option B: Build, Test & Deploy from Source

```powershell
# 1. Clone repository
git clone https://github.com/Horikita-9-Suzune-Max-Ultrafast/antigravity-hub.git
cd antigravity-hub

# 2. Install dev-only UI build tools (never copied into deployed bundle)
npm install

# 3. Run full 64-file automated test suite (329 test cases, isolated temp dirs)
npm test

# 4. Build single-file MCP App UI and deploy to ~/.gemini/config/plugins/context-cache
npm run deploy

# 5. Run diagnostics / build portable Release zip (with SHA-256)
npm run doctor
npm run pack:release
```

---

## Key Features

### 1. Context Inspector & Asset Inspector Modal
- Aligns live `input_tokens + cache_read_tokens` against the active model's context limit, with interactive model-switch water-level simulation.
- Breaks down usage into `Messages`, `System baseline`, `MCP tools` (eager vs. `deferred`), `Skills`, `Memory & Rules`, and `Custom agents`.
- **Click-Through Asset Inspection**: Inspect read-only redacted source for any rule, skill, or agent (with copy-path and open-file actions), or inspect every tool and token bar inside an MCP server with one-click jump to Governance.
- **Bloat Attribution**: Surfaces top 3 context consumers and zero-token warnings when usage crosses the threshold (default `75%`) or any MCP server exceeds `15K` tokens.

### 2. Multi-Agent Live Calls, TPS Telemetry & Alert Jumps
- Automatically discovers sub-agents launched via `invoke_subagent` (`主`, `子1`, `子2`…) and merges their transcripts for step-level inspection, agent/model summaries, multi-dimensional filtering, and a hero summary bar (steps, token-weighted TPS, estimated cost, active model).
- **1-to-1 Dual-Source Timing & Weighted TPS**: Matches `PreInvocation` → `PostInvocation` `hook_ms` strictly 1-to-1 by `startMs`, falling back cleanly to `hybrid_tool_split` / `transcript_fallback`; calculates token-weighted average TPS.
- **Prefix-Cache Drop Attribution & Step Anatomy**: Classifies drops into `model_changed`, `idle_ttl_expired`, `context_compacted_or_reset`, and `prefix_mutated_unknown` with an expandable anatomy drawer.
- **Zero-Token Clickable Alerts**: Detects 4 alert classes locally (high context, cache drop, sub-agent burst, 3-step low TPS `< 15 tok/s`); clicking an alert jumps straight to the target step or context section. Optionally renders a user-only single-line chat status banner (`systemMessage: ""`).

### 3. Multi-Conversation Auto-Follow, Sub-Agent Retention & Active Aggregation
- **Live Auto-Follow**: Hooks track the latest active conversation and workspace on `SessionStart`, `PreInvocation`, `PostInvocation`, and `Stop`, keeping all monitors aligned with the active conversation's Git branch, rules, and vault.
- **Active Aggregation & Persistent Sub-Agents**: Recent active sub-agents remain selectable for 2 hours even after returning to the main thread; includes an **"All Running Conversations (Main + Sub)"** aggregate view.
- **Cross-View Sync & Pin Toggle**: Picking a conversation in any view syncs all open monitors; toggle follow/pin anytime.

### 4. Git-Aware Cross-Session Vault & 3-Source Handoff Capsule
- Performs strictly **read-only** Git fingerprint/branch/`HEAD` detection (never writes inside target repos) and isolates `working_state`, `decision`, `architecture`, `pitfall`, and `Stop` checkpoints by `project_id + branch`.
- Auto-redacts secrets (Bearer tokens, API keys, JWTs, PEM private keys) before writing to disk; injects a `< 500 tokens` brief at `SessionStart` with `HEAD` staleness indicators.
- **3-Source Auto-Aggregated Handoff Capsule (0 LLM Tokens)**: Combines Vault decisions, active `transcript.jsonl` (recent user requests, edited files, Artifacts), and live Git changes (`M`/`A`/`?`) + last 2 commits. Supports **Compact (500t) / Standard (1200t) / Full (2500t)** live recalculation, inline editable Active Goal & Next Action, and selectable items with one-click copy or `updateModelContext` attachment.

### 5. Native Frameless Floating Host, Radix Mini Bar, Gemini KV Timer & Settings
- **Auto-Launch on Antigravity Startup**: Opens the frameless floating window once per Antigravity lifecycle (deduplicated by `language_server.exe` PID, auto-closes on exit, toggleable in Settings).
- **Mini Floating Bar 5-Chip Radix Styling & Follow-Cursor Studio**:
  - Distinct light/dark-adaptive Radix UI Colors semantic chips: Context (Indigo), TPS (Violet / low-TPS Amber), KV Countdown (Cyan → Amber → Red), Model (Slate with crisp 1px border), Cache Hit (Green).
  - 5 quick length presets (`Mini 1` to `Full 5`) plus free horizontal drag-resizing; Settings includes a live preview bar with follow-cursor FLIP drag-and-drop and click-to-swap ordering.
- **Gemini KV Cache Freshness Countdown & Three-State Icon**: Zero-token local 1-second countdown after each turn (15m default reference window, customizable) tinting the Hub icon **Blue → Amber → Red**.
- **Native Windows Frameless WebView2 Floating Window**: Launches over an ephemeral `127.0.0.1` port with one-time token auth (falling back to Edge/Chrome `--app` on other platforms), supporting Always-on-Top, quick-collapse mini bar, independent minimize/restore, high-DPI scaling, 8-edge resize, and port release on close.
- **Monitor Safe Restart, Self-Update & 4-Section Settings**: Confirmation-guarded detached **Restart Antigravity** (never touches `app.asar`), manual **Check Updates & SHA-256 Verified One-Click Update** (strict official GitHub Release allowlist, Zip-Slip protection, atomic directory swap with automatic rollback, zero user data touched), plus Settings grouped into General & Language, Monitor & Alerts, Floating Window, and Maintenance & Actions.

### 6. Ecosystem & Harness Governance
- **Effective Harness Stack & Offline 3-in-1 Linter**: Scans Rules, Skills, Hooks, and MCP servers across `P1 Workspace > P2 Global > P3 Plugin > P4 Built-in`, detecting broken MCP targets, shadowed/broken skills (filtering code blocks and placeholder links), and plaintext secrets (auto-redacted) offline.
- **Tiered Remediation & Persistent Ignore**: Skill/config findings open an editable preset prompt modal to send directly to the active Agent (or copy in full-page views) plus batch bundling; heavy MCPs jump to the toggle list; secret alerts offer redacted preview; per-finding ignore updates health scores immediately and is restorable anytime.
- **Multi-Signal Classifier & Interactive Scenario Profiles**: Classifies plugins and global MCPs via weighted bilingual signals across manifest descriptions, `SKILL.md`, MCP tool names, and launch args. Pin core plugins, override categories, preview per-item Rules/Skills/MCP token deltas in a checkbox diff modal, and save as custom profiles in one step.
- **5-Layer Guardrails & Snapshot Time Machine**: Protects `context-cache` from accidental disablement, captures immutable host config snapshots before every write, and supports one-click lossless rollback in UI or via `ctx gov rollback`.

### 7. Local Wallpaper Engine (`Appearance & Wallpaper`)
- **Zero-Intrusion Hot Reload**: Pushes live visual updates through the existing fail-open client runtime without repacking `app.asar`, with instant toggle and CLI emergency disable (`ctx wallpaper off`).
- **Local Library & Read-Only Folders**: Supports external local wallpaper library (15 MiB circuit breaker + Blob cleanup) and 100% read-only folder scanning, with source filtering, custom library subset rotation, 1-minute custom intervals, and dual-buffer crossfade.
- **Real-Time Tuning & Theme Bindings**: Drag sliders for live opacity, blur, saturation, global scrim, panel `scrimOpacity`, and glassmorphism, with independent light/dark theme bindings.

### 8. Legacy Patch Status & One-Click Restore (Client Localization Isolated in v2.0.0)
- **Strictly Isolated**: Since Antigravity now ships official Simplified Chinese UI, client localization patching and runtime translation are locked off across config, compiled bundles, CLI, and MCP tools so they never interfere with official UI or native menus.
- **Lossless Legacy Restore**: The underlying streaming ASAR status detector and clean-backup verifier remain intact so users who patched `app.asar` in earlier versions can still check status or run one-click lossless restore in **Client Mods → Runtime & Restore** or via CLI (`ctx i18n status` / `ctx i18n restore`).

---

## Architecture & Design Principles

### Two-Tier Tool Visibility Isolation (0 LLM Tokens for UI Polling)

| Tier | Tools | Visibility | Model Context Impact |
| :--- | :--- | :--- | :--- |
| **Model-Visible (5 slim tools)** | `ctx_open_monitor`, `ctx_brief`, `ctx_save`, `ctx_search`, `ctx_doctor` | `["model", "app"]` | Minimal footprint (~`0.6K` tokens) |
| **App-Only (9 private tools + Steps pane)** | `app_get_context_breakdown`, `app_get_calls`, `app_vault_manage`, `app_config_manage`, `app_doctor_action`, `app_i18n_manage`, `app_governance_manage`, `app_appearance_manage`, `app_review_manage`, `app_open_steps` | `["app"]` | **0 tokens** (invisible to model) |

### Five-Layer Anti-Fragile Design
1. **Zero Runtime Dependencies**: Core Engine, Hooks, MCP Stdio Server, and CLI run purely on Node.js 24 native modules (`node:sqlite`, `node:http`, `node:crypto`). Deployed bundles contain **zero `node_modules`**.
2. **External Truth Source + Rebuildable Index**: Markdown and append-only JSONL files live in `%USERPROFILE%\.context-cache` (or `CONTEXT_CACHE_DATA_DIR`). SQLite WAL + FTS5 (`index.sqlite`) can be deleted and rebuilt losslessly anytime.
3. **Thin Fail-Open Hook Adapter**: Registers only `SessionStart`, `PreInvocation`, `PostInvocation`, and `Stop` (**no `PreToolUse`**). Enforces a 5s hard timeout, camelCase/snake_case normalization, redacted `schema-drift.jsonl`, and a 3-strike circuit breaker that always fails open with `{}` and exit code `0`.
4. **Spaced Windows Path Safety**: `hooks.json` uses relative paths + `--no-warnings`, and portable Release bundles use Antigravity's `${PLUGIN_ROOT}` expansion with zero hardcoded local paths.
5. **Host-Safe Deployment**: Normal monitoring and repair never modify Antigravity binaries or `~/.gemini/config/config.json`.

---

## CLI Usage

The host-agnostic CLI (`bin/ctx.mjs`) works in any terminal:

```powershell
# Print <500t project brief
node --no-warnings bin/ctx.mjs brief

# Save a redacted decision entry
node --no-warnings bin/ctx.mjs save --kind decision --title "Title" --summary "Key rationale" --tags arch,cache

# Full-text FTS5 search
node --no-warnings bin/ctx.mjs search "cache drop"

# Inspect calls/TPS or module toggle status
node --no-warnings bin/ctx.mjs calls
node --no-warnings bin/ctx.mjs modules status

# Run diagnostics / self-healing repair (rebuild FTS5 index + reset circuit breaker; add --resync-telemetry to recompute historical TPS)
node --no-warnings bin/ctx.mjs doctor
node --no-warnings scripts/doctor.mjs --repair
node --no-warnings bin/ctx.mjs doctor --repair --resync-telemetry

# Export sanitized backup to ~/.context-cache/exports/
node --no-warnings bin/ctx.mjs export

# Ecosystem governance status, offline lint, and host config rollback escape hatch
node --no-warnings bin/ctx.mjs gov status
node --no-warnings bin/ctx.mjs gov lint
node --no-warnings bin/ctx.mjs gov snapshots
node --no-warnings bin/ctx.mjs gov rollback

# Appearance & wallpaper status, rotation, and emergency off
node --no-warnings bin/ctx.mjs wallpaper status
node --no-warnings bin/ctx.mjs wallpaper next
node --no-warnings bin/ctx.mjs wallpaper off

# Legacy localization patch status & one-click restore (localization is isolated in v2.0.0)
node --no-warnings bin/ctx.mjs i18n status
node --no-warnings bin/ctx.mjs i18n restore
```

---

## Upgrading, Uninstalling & Rollback

### Smooth Upgrade
- **In-App One-Click Update (v1.5.4+ Recommended)**: Open **Settings → Maintenance & Actions**, click **Check Updates**, then click **Update Now (SHA-256)** to verify checksums, atomically swap the plugin directory (auto-rollback on lock/error), and safely restart Antigravity.
- **Prebuilt Bundle Manual Extract**: Download the latest `context-cache-v2.1.1-plugin.zip` and extract over `~/.gemini/config/plugins`. All vault memories, wallpapers, governance preferences, and snapshots live in `%USERPROFILE%\.context-cache` with **zero data loss**.
- **Source Users**: Run `git pull && npm run deploy`.

### Clean Uninstall & Lossless Rollback
1. **If you applied Chinese Localization**: Click **Restore Original** in the Localization tab (or run `node --no-warnings ~/.gemini/config/plugins/context-cache/bin/ctx.mjs i18n restore`).
2. **If you switched Governance profiles**: Roll back to your baseline snapshot in **Governance → Snapshots** (or run `ctx gov rollback`).
3. **Remove the plugin**: Delete `~/.gemini/config/plugins/context-cache` (and optionally `%USERPROFILE%\.context-cache` if you also want to remove local memories and cached wallpapers).

---

## FAQ

<details>
<summary><strong>1. Does Antigravity Hub consume my model quota or extra tokens?</strong></summary>

No. Live monitoring refreshes, floating window updates, Asset Inspector previews, Handoff Capsule generation, offline governance linting, wallpaper hot-reloading, and localization run exclusively over private `app`-only tools or local files at **0 LLM token cost**. Only 5 slim tool schemas (~`0.6K` tokens) are visible to the model.
</details>

<details>
<summary><strong>2. Why does the plugin fail with a missing <code>node:sqlite</code> error?</strong></summary>

Ensure **Node.js >= 24.0.0** is installed (`node -v`). Antigravity Hub relies on Node 24's built-in `node:sqlite` to maintain zero runtime dependencies.
</details>

<details>
<summary><strong>3. Will Localization or Wallpaper break Antigravity after an official update?</strong></summary>

- **Wallpaper**: Introduces zero new ASAR injection points and can be disabled instantly in UI or via `ctx wallpaper off`.
- **Localization**: Preserves a verified clean `app.asar` backup before patching and supports one-click restore. Battle-tested through live in-place upgrades to **Antigravity `2.35.1` → `2.35.2` → `2.36.0` → `2.38.0` → `2.39.0`**: the app starts normally after the update overwrites `app.asar`, the Hub accurately detects the clean new version, `.bak` is automatically refreshed with the new clean original on re-apply (preventing accidental downgrade), and your wallpaper settings return automatically.
</details>

<details>
<summary><strong>4. Does it write temporary files into my Git repositories?</strong></summary>

**Never.** Target workspaces are strictly read-only. All plugin data, indexes, snapshots, and wallpapers live under `%USERPROFILE%\.context-cache`. Secrets (API keys, Bearer tokens, JWTs, PEM keys) are auto-redacted, and asset previews strictly enforce root whitelists while rejecting `.env` and private key files.
</details>

---

## Repository Structure

```text
context-cache/
├── bin/
│   ├── ctx.mjs                          # Host-agnostic CLI (vault / monitor / doctor / gov / wallpaper / i18n)
│   └── hub-monitor.mjs                  # Unified hub-daemon standalone desktop monitor entry
├── src/
│   ├── core/                            # Zero-dependency Node.js 24 core engine
│   │   ├── module-registry.mjs          # Shared Backend + Frontend Module Registry (3 Core + 1 Optional Client Mods)
│   │   ├── paths.mjs                    # Cross-platform paths & external data directory resolution
│   │   ├── config.mjs                   # Config (v3 migration), module toggles, model limits, pricing & mini-bar layout
│   │   ├── hooks-mode.mjs               # Orthogonal plugin hooks.json composer (monitor hooks + experimental auto-relay)
│   │   ├── redact.mjs                   # Secret & credential redaction filter
│   │   ├── git-context.mjs              # Read-only Git inspection (branch, changed files, recent commits)
│   │   ├── storage.mjs                  # Atomic Markdown / JSONL truth-source I/O
│   │   ├── index-db.mjs                 # node:sqlite WAL + FTS5 derived index & lossless rebuild
│   │   ├── vault.mjs                    # Cross-session memory CRUD, Compact Brief & 3-source Handoff Capsule
│   │   ├── context-inspector.mjs        # Context breakdown, asset metadata, redacted preview & bloat analysis
│   │   ├── transcript-parser.mjs        # Incremental multi-version transcript parser & sub-agent discovery
│   │   ├── native-step-metrics.mjs      # Zero-dep read-only native DB reader (nanosecond TTFT, decode duration & exact thinking split)
│   │   ├── telemetry.mjs                # Multi-agent calls, Decode TPS, tool-exec stripping, cache-drop attribution & 4 alert classes
│   │   ├── session-tracker.mjs          # Active conversation auto-follow & cross-view sync
│   │   ├── popout-server.mjs            # 127.0.0.1 token-authenticated floating host server
│   │   ├── win-floating-host.ps1        # Windows native frameless WebView2 floating window host
│   │   ├── client-restart.mjs           # Detached safe Antigravity restart (never touches app.asar)
│   │   ├── self-update.mjs              # GitHub Release update check, SHA-256 verification & atomic swap
│   │   ├── doctor.mjs                   # Diagnostics, schema-drift report, backup export & self-healing
│   │   ├── relay/                       # Experimental cross-session auto-relay engine (engine / launcher / policy, SQLite mutex & dedup)
│   │   ├── review/                      # Local code review engine (Git diff parser, L1 static rules, native gates, L2 subagent flow)
│   │   ├── governance/                  # Ecosystem governance (scanner, 4-pillar scoring, classifier, profiles, linter, snapshots)
│   │   ├── appearance/                  # Local wallpaper engine (library, read-only scan, rotation, fallback)
│   │   └── i18n/                        # Legacy streaming ASAR status & restore engine (localization isolated/disabled in v2.0.0)
│   ├── standalone/                      # Unified hub-daemon core, desktop supervisor, handoff reader & SQLite v2 cache
│   ├── adapters/antigravity/            # Thin fail-open Hook adapter (5s timeout, 3-strike circuit breaker, relay-hook & relay-launcher)
│   ├── mcp/server.mjs                   # Zero-dep MCP Stdio Server (5 Model + 9 App-Only + Steps pane)
│   └── ui/                              # Self-contained single-file modular console frontend
│       ├── index.html                   # Slim console shell assembling 6 modular partials via INCLUDE
│       ├── partials/                    # monitor / review / governance / client-mods / settings / modals HTML partials
│       ├── styles.css                   # Light/dark Radix UI Colors theme & Mini Bar semantic chips
│       ├── app.mjs                      # Monitor UI, live module visibility & floating host integration
│       ├── i18n-ui.mjs                  # Zero-dep zh-CN / English UI dictionary
│       ├── build-ui.mjs                 # esbuild + partial assembly + lossless i18n packing bundler
│       └── modules/                     # monitor-* / review / governance / client-mods / appearance / settings
├── plugin/                              # Antigravity plugin manifest, hooks, rules, skills & logo
├── scripts/                             # deploy.mjs, install-hub.mjs, pack-release.mjs, pack-hub-release.mjs & doctor.mjs
├── tests/                               # 64 automated test suites (329 E2E / unit / concurrency & resilience test cases)
├── LICENSE                              # MIT License
├── README.md                            # Simplified Chinese documentation
├── README.en.md                         # English documentation
└── package.json
```

---

## License

Licensed under the [MIT License](./LICENSE).
