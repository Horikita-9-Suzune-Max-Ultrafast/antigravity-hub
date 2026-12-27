# Antigravity Hub (`context-cache`)

## Overview
Unified monitoring core (`hub-daemon`), trusted desktop supervisor (`hub-desktop-host`), and Antigravity MCP plugin (`context-cache-server`).

## Stack & Runtime
- Pure Node.js 24 ESM (`node:sqlite`, `node:http`, `node:crypto`, zero runtime `node_modules`).
- Windows native floating window host: `src/core/win-floating-host.ps1` (compiled WebView2 host cached under `<dataDir>/runtime/host-bin`).
- Frontend build: `src/ui/build-ui.mjs` -> `dist/{monitor,dashboard,steps,prompts}.html`.

## Verification Commands
- Unit & integration tests: `node --test tests/*.test.mjs`
- Build UI: `npm run build:ui` (or `node src/ui/build-ui.mjs`)
- Standalone pack (R1 reference): `node scripts/pack-standalone-candidate.mjs --out <dir> --tag <tag> --label <label>`

## Data & Off-C Boundaries
- Default user data: `%USERPROFILE%\.context-cache` (NEVER mutate in tests; always pass isolated `CONTEXT_CACHE_DATA_DIR`, `ANTIGRAVITY_APP_DATA_DIR`, `ANTIGRAVITY_CONFIG_DIR`, `CONTEXT_CACHE_PLUGIN_DIR`, `ANTIGRAVITY_AUDIT_LOG_PATH`).
- R2 isolated storage: `<dataDir>/monitor/v2/{monitor-cache.sqlite,prefs.json,daemon.endpoint.json,daemon.token,desktop-window.lock,shutdown-intent.json,maintenance.lock}`.
- Cross-version single writer lock: `<dataDir>/monitor/runtime.lock`.
- Test intermediates & scratch: `D:\temp\hub-r2-test\*`.
- Standalone deliverables: `D:\Antigravity-Outputs\packages\antigravity-hub-r2\*`.
- Live plugin (DO NOT overwrite during dev/QA): `%USERPROFILE%\.gemini\config\plugins\context-cache`.
- Protected backups: `D:\Backups\antigravity-hub-pre-r1-final2-20261221-205743` and `D:\Backups\context-cache-worktree-pre-r2-20261221-220148`.

## Branch & Baseline
- R1-Final.2 frozen tag: `r1-final.2-verified` (`1d28e6f`).
- R2 dev branch: `feat/r2-unified-hub`.
