#!/usr/bin/env node
/**
 * Antigravity Hub — CLI Entrypoint for Experimental Auto-Relay Conversation Launcher.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runRelayLauncher } from '../../core/relay/launcher.mjs';

async function main() {
  const result = await runRelayLauncher(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`relay-launcher failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
