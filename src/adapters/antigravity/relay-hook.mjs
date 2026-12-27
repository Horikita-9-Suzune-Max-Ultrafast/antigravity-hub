#!/usr/bin/env node
/**
 * Antigravity Hub — Thin Fail-Open Hook Adapter for Experimental Auto-Relay.
 * Always responds with valid JSON (`{}` on any error) within hard timeout and exits 0.
 */
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { evaluateContextHandoffHook } from '../../core/relay/engine.mjs';

function readStdinWithTimeout(timeoutMs = 2000) {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => done(data), timeoutMs);
    timer.unref?.();

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
      if (data.length > 2 * 1024 * 1024) done(data);
    });
    process.stdin.on('end', () => done(data));
    process.stdin.on('error', () => done(data));
    process.stdin.resume();
  });
}

function parseCliArgs(argv) {
  const args = { event: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--event' && argv[i + 1]) args.event = argv[++i];
    else if (argv[i].startsWith('--event=')) args.event = argv[i].slice('--event='.length);
  }
  return args;
}

async function runCli() {
  let responded = false;
  const emitAndExit = (obj) => {
    if (responded) return;
    responded = true;
    try {
      process.stdout.write(JSON.stringify(obj ?? {}) + '\n');
    } catch {
      process.stdout.write('{}\n');
    }
    process.exit(0);
  };

  const watchdog = setTimeout(() => emitAndExit({}), 4000);
  watchdog.unref?.();

  process.on('uncaughtException', () => emitAndExit({}));
  process.on('unhandledRejection', () => emitAndExit({}));

  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const raw = await readStdinWithTimeout(2000);
    const result = evaluateContextHandoffHook(raw, { event: cli.event });
    emitAndExit(result);
  } catch {
    emitAndExit({});
  }
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  void runCli();
}
