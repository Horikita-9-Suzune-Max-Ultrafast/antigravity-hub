#!/usr/bin/env node
/**
 * Standalone on-demand hub-daemon process entrypoint (Scheme C, Rev.1).
 */
import path from 'node:path';
import { startHubDaemon } from '../src/standalone/daemon-server.mjs';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--data-dir=')) opts.dataDir = a.slice(11);
    else if (a === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (a.startsWith('--app-data-dir=')) opts.appDataDir = a.slice(15);
    else if (a === '--app-data-dir' && argv[i + 1]) opts.appDataDir = argv[++i];
    else if (a.startsWith('--config-dir=')) opts.configDir = a.slice(13);
    else if (a === '--config-dir' && argv[i + 1]) opts.configDir = argv[++i];
    else if (a.startsWith('--plugin-dir=')) opts.pluginDir = a.slice(13);
    else if (a === '--plugin-dir' && argv[i + 1]) opts.pluginDir = argv[++i];
    else if (a.startsWith('--audit-log-path=')) opts.auditLogPath = a.slice(17);
    else if (a === '--audit-log-path' && argv[i + 1]) opts.auditLogPath = argv[++i];
    else if (a.startsWith('--launch-origin=')) opts.launchOrigin = a.slice(16);
    else if (a === '--launch-origin' && argv[i + 1]) opts.launchOrigin = argv[++i];
    else if (a === '--no-backfill') opts.backfill = false;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.dataDir) opts.dataDir = path.resolve(opts.dataDir);
  if (opts.appDataDir) opts.appDataDir = path.resolve(opts.appDataDir);
  if (opts.configDir) opts.configDir = path.resolve(opts.configDir);
  if (opts.pluginDir) opts.pluginDir = path.resolve(opts.pluginDir);
  if (opts.auditLogPath) opts.auditLogPath = path.resolve(opts.auditLogPath);

  const daemon = await startHubDaemon({
    ...opts,
    onStopped: ({ reason } = {}) => {
      process.exit(String(reason || '').startsWith('lock_guard_lost') ? 3 : 0);
    },
  });

  if (!daemon.ok) {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      code: daemon.code,
      ownerMode: daemon.ownerMode || null,
      reason: daemon.reason || null,
      guardFailureReason: daemon.guardFailureReason || null,
      error: daemon.error || daemon.reason,
    })}\n`);
    process.exit(daemon.code === 'ALREADY_RUNNING' ? 0 : 2);
  }

  process.on('SIGINT', () => { daemon.stop('sigint').catch(() => process.exit(0)); });
  process.on('SIGTERM', () => { daemon.stop('sigterm').catch(() => process.exit(0)); });
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify({ ok: false, code: 'DAEMON_CRASH', error: err?.message || String(err) })}\n`);
  process.exit(1);
});
