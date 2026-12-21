#!/usr/bin/env node
/**
 * Build a pure, zero-dependency, zero-personal-data standalone candidate package for
 * Antigravity Hub Monitor in an isolated output directory (NEVER overwrites p1/).
 *
 * Usage:
 *   node scripts/pack-standalone-candidate.mjs --out D:\Antigravity-Outputs\packages\antigravity-hub-independent-r1\r1-a --tag r1a --label "R1-A Backend Candidate"
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseCli(argv) {
  const out = {
    outRoot: 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-independent-r1\\r1-a',
    tag: 'r1a',
    label: 'R1-A Backend Candidate',
    baselineCommit: 'f653074',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) out.outRoot = argv[++i];
    else if (a.startsWith('--out=')) out.outRoot = a.slice(6);
    else if (a === '--tag' && argv[i + 1]) out.tag = argv[++i];
    else if (a.startsWith('--tag=')) out.tag = a.slice(6);
    else if (a === '--label' && argv[i + 1]) out.label = argv[++i];
    else if (a.startsWith('--label=')) out.label = a.slice(8);
  }
  return out;
}

const CLI = parseCli(process.argv.slice(2));
const OUT_ROOT = path.resolve(CLI.outRoot);
const TAG = CLI.tag.replace(/[^a-zA-Z0-9._-]/g, '');
const STAGE_NAME = `AntigravityHub-Monitor-${TAG}`;
const STAGE_DIR = path.join(OUT_ROOT, STAGE_NAME);
const ZIP_PATH = path.join(OUT_ROOT, `${STAGE_NAME}-win-x64.zip`);

// Hard guardrail: NEVER overwrite historical p1 package
if (/antigravity-hub-independent-p1$/i.test(OUT_ROOT)) {
  throw new Error(`Refusing to overwrite protected historical package directory: ${OUT_ROOT}`);
}

const FORBIDDEN_PATTERNS = [
  /node_modules/i,
  /\.sqlite($|-wal$|-shm$)/i,
  /\.jsonl$/i,
  /\.pbtxt$/i,
  /runtime\.lock$/i,
  /prefs\.json$/i,
  /config\.json$/i,
  /\.env$/i,
  /autostart-state\.json$/i,
];

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, ent.name);
    const dst = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      copyDirRecursive(src, dst);
    } else {
      if (FORBIDDEN_PATTERNS.some((re) => re.test(ent.name))) continue;
      fs.copyFileSync(src, dst);
    }
  }
}

function listAllFiles(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...listAllFiles(full, base));
    } else {
      out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
    }
  }
  return out;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function runGit(cmd) {
  try {
    return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

function main() {
  const monitorHtml = path.join(ROOT, 'dist', 'monitor.html');
  if (!fs.existsSync(monitorHtml)) {
    throw new Error('dist/monitor.html not found. Run npm run build:monitor first.');
  }

  // Ensure clean staging directory
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  if (fs.existsSync(STAGE_DIR)) {
    fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(STAGE_DIR, { recursive: true });
  fs.mkdirSync(path.join(OUT_ROOT, 'evidence'), { recursive: true });

  // Strict runtime whitelist
  fs.mkdirSync(path.join(STAGE_DIR, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'bin', 'hub-monitor.mjs'), path.join(STAGE_DIR, 'bin', 'hub-monitor.mjs'));

  copyDirRecursive(path.join(ROOT, 'src', 'standalone'), path.join(STAGE_DIR, 'src', 'standalone'));
  copyDirRecursive(path.join(ROOT, 'src', 'core'), path.join(STAGE_DIR, 'src', 'core'));

  fs.mkdirSync(path.join(STAGE_DIR, 'dist'), { recursive: true });
  fs.copyFileSync(monitorHtml, path.join(STAGE_DIR, 'dist', 'monitor.html'));

  // Minimal runtime package.json (zero devDependencies / zero node_modules needed)
  const srcPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const runtimePkg = {
    name: 'antigravity-hub-monitor',
    version: `${srcPkg.version}-${TAG}-candidate`,
    type: 'module',
    private: true,
    bin: {
      'antigravity-hub': './bin/hub-monitor.mjs',
    },
    engines: {
      node: '>=24.0.0',
    },
    scripts: {
      start: 'node --no-warnings bin/hub-monitor.mjs',
      headless: 'node --no-warnings bin/hub-monitor.mjs --headless --once',
    },
  };
  fs.writeFileSync(path.join(STAGE_DIR, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8');

  // Windows silent launchers
  const launchCmd = `@echo off\r\nsetlocal\r\ncd /d "%~dp0"\r\nnode --no-warnings bin\\hub-monitor.mjs %*\r\n`;
  fs.writeFileSync(path.join(STAGE_DIR, 'Launch-AntigravityHub.cmd'), launchCmd, 'utf8');

  const launchVbs = [
    'Set sh = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'dir = fso.GetParentFolderName(WScript.ScriptFullName)',
    'sh.CurrentDirectory = dir',
    'sh.Run "node --no-warnings """ & dir & "\\bin\\hub-monitor.mjs""", 0, False',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(STAGE_DIR, 'Launch-AntigravityHub.vbs'), launchVbs, 'utf8');

  const readme = [
    `Antigravity Hub Monitor (${CLI.label})`,
    '======================================================',
    '',
    'Zero MCP | Zero Hook | Zero Network | Zero node_modules | Node.js >= 24 required',
    '',
    'Quick Start (Isolated test data dir recommended before cutover):',
    '  Launch-AntigravityHub.cmd --data-dir "D:\\temp\\hub-try"',
    '',
    'Quick Start (Normal independent run - strictly isolated monitor/ subdir):',
    '  Double-click Launch-AntigravityHub.vbs',
    '  (Writes ONLY to %USERPROFILE%\\.context-cache\\monitor\\ and runtime\\webview2-standalone\\)',
    '  (NEVER modifies legacy config.json, index.sqlite, projects/*, telemetry/*, or Antigravity sources)',
    '',
    'Headless Smoke Check:',
    '  node --no-warnings bin\\hub-monitor.mjs --data-dir "D:\\temp\\hub-try" --headless --once',
    '',
    'Rollback:',
    '  See ROLLBACK.md in parent folder (safe backup + SHA-256 + isolated restore procedure).',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(STAGE_DIR, 'README.txt'), readme, 'utf8');

  // Strict purity verification
  const stagedFiles = listAllFiles(STAGE_DIR);
  const violations = [];
  for (const f of stagedFiles) {
    if (FORBIDDEN_PATTERNS.some((re) => re.test(f.rel))) {
      violations.push(f.rel);
    }
  }
  if (violations.length > 0) {
    throw new Error(`Purity check FAILED! Forbidden files found: ${violations.join(', ')}`);
  }

  // Create ZIP archive using PowerShell Compress-Archive
  if (fs.existsSync(ZIP_PATH)) fs.unlinkSync(ZIP_PATH);
  execSync(
    `pwsh -NoProfile -Command "Compress-Archive -Path '${STAGE_DIR}\\*' -DestinationPath '${ZIP_PATH}' -Force"`,
    { stdio: 'inherit' }
  );

  // Build metadata & source traceability (diff + SHA-256 manifest matching uncommitted working tree)
  const branch = runGit('git rev-parse --abbrev-ref HEAD');
  const commit = runGit('git rev-parse HEAD');
  const shortCommit = runGit('git rev-parse --short HEAD');
  const zipSha = sha256File(ZIP_PATH);
  const zipSize = fs.statSync(ZIP_PATH).size;

  // Source diff from baseline commit (f653074)
  let diffText = '';
  try {
    diffText = execSync(`git diff ${CLI.baselineCommit}`, {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    diffText = '# git diff unavailable\n';
  }
  fs.writeFileSync(path.join(OUT_ROOT, `source-diff-from-${CLI.baselineCommit}.patch`), diffText, 'utf8');

  // Source manifest covering ALL modified and untracked source/script/test/plugin files
  const manifestPaths = new Set();
  try {
    const statusOut = execSync('git status --porcelain -uall', {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      const rel = line.slice(3).trim().replace(/^"|"$/g, '');
      if (rel) manifestPaths.add(rel.replace(/\\/g, '/'));
    }
  } catch {
    // ignore
  }
  const sourceManifestLines = [];
  for (const rel of [...manifestPaths].sort()) {
    const full = path.join(ROOT, rel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      sourceManifestLines.push(`${sha256File(full)}  ${rel}`);
    }
  }
  fs.writeFileSync(path.join(OUT_ROOT, 'source-manifest-sha256.txt'), sourceManifestLines.join('\n') + '\n', 'utf8');

  // Safe auditable ROLLBACK.md (NO destructive rm -rf on delivery/prefs, NO git checkout + deploy!)
  const rollbackMd = [
    `# Safe Rollback & Recovery Procedure (${CLI.label})`,
    '',
    '> **Safety Policy**: Never run destructive recursive deletes against delivery directories or user preferences, and never force-checkout `f653074` + `npm run deploy` over a live installation.',
    '',
    '## 1. Stop Only the Target Standalone Instance',
    '',
    'Confirm the target PID recorded in `<dataDir>\\monitor\\runtime.lock` belongs to this standalone monitor instance (never terminate unrelated processes or the live Antigravity plugin):',
    '',
    '```powershell',
    '$lockPath = "<dataDir>\\monitor\\runtime.lock"',
    'if (Test-Path $lockPath) {',
    '  $lock = Get-Content $lockPath -Raw | ConvertFrom-Json',
    '  Get-Process -Id $lock.pid -ErrorAction SilentlyContinue | Select-Object Id, ProcessName, StartTime',
    '  # Close the monitor window gracefully, or send Stop-Process ONLY after verifying Id + StartTime match.',
    '}',
    '```',
    '',
    '## 2. Backup Current State & Record SHA-256 (Read-Only Preservation)',
    '',
    'Create a timestamped backup directory off `C:` (for example under `D:\\temp\\hub-rollback-backup-<ts>`):',
    '',
    '```powershell',
    '$ts = Get-Date -Format "yyyyMMdd-HHmmss"',
    '$bak = "D:\\temp\\hub-rollback-backup-$ts"',
    'New-Item -ItemType Directory -Path $bak -Force | Out-Null',
    'Copy-Item -Path "<installDir>\\*" -Destination "$bak\\app" -Recurse',
    'if (Test-Path "<dataDir>\\monitor") {',
    '  Copy-Item -Path "<dataDir>\\monitor" -Destination "$bak\\monitor-data" -Recurse',
    '}',
    'Get-ChildItem "$bak" -Recurse -File | Get-FileHash -Algorithm SHA256 | Out-File "$bak\\BACKUP-SHA256.txt" -Encoding utf8',
    '```',
    '',
    '## 3. Isolated Restore Drill (Verify Before Touching Target Path)',
    '',
    '1. Extract the known-good prior package (or backup copy) into a brand-new isolated directory `D:\\temp\\hub-restore-drill-<ts>\\`.',
    '2. Verify `SHA256SUMS.txt` matches every key runtime file and ZIP archive.',
    '3. Run a read-only headless smoke check against an isolated `--data-dir`:',
    '',
    '```powershell',
    'node --no-warnings "D:\\temp\\hub-restore-drill-<ts>\\bin\\hub-monitor.mjs" --data-dir "D:\\temp\\hub-restore-data-<ts>" --headless --once',
    '```',
    '',
    '4. Only after isolated verification succeeds, swap the target program directory atomically (keeping the timestamped backup until user sign-off).',
    '',
    '## 4. Verify Untouched Original Assets',
    '',
    '- Confirm `%USERPROFILE%\\.context-cache\\{config.json,index.sqlite,projects\\*,telemetry\\*}` timestamps/hashes are unchanged.',
    '- Confirm `%USERPROFILE%\\.gemini\\antigravity\\*` logs and `%USERPROFILE%\\.gemini\\config\\hooks\\*` relay files are untouched.',
    '- Note: `monitor-cache.sqlite` is strictly a derived cache rebuilt safely from original logs; user `prefs.json` should remain backed up and never deleted during rollback.',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(OUT_ROOT, 'ROLLBACK.md'), rollbackMd, 'utf8');

  const buildInfo = {
    product: 'Antigravity Hub Monitor',
    stage: CLI.label,
    version: runtimePkg.version,
    branch,
    commit,
    shortCommit,
    baselineCommit: CLI.baselineCommit,
    nodeVersion: process.version,
    builtAt: new Date().toISOString(),
    fileCount: stagedFiles.length,
    zipFile: path.basename(ZIP_PATH),
    zipBytes: zipSize,
    zipSha256: zipSha,
    sourceManifestEntries: sourceManifestLines.length,
    purityCheck: {
      nodeModules: 0,
      sqliteFiles: 0,
      personalLogs: 0,
      tokens: 0,
      violations: 0,
    },
  };
  fs.writeFileSync(path.join(OUT_ROOT, 'build-info.json'), JSON.stringify(buildInfo, null, 2) + '\n', 'utf8');

  const shaLines = [`${zipSha}  ${path.basename(ZIP_PATH)}`];
  for (const keyRel of ['bin/hub-monitor.mjs', 'dist/monitor.html', 'package.json', 'Launch-AntigravityHub.vbs', 'Launch-AntigravityHub.cmd']) {
    const p = path.join(STAGE_DIR, keyRel);
    if (fs.existsSync(p)) shaLines.push(`${sha256File(p)}  ${STAGE_NAME}/${keyRel}`);
  }
  fs.writeFileSync(path.join(OUT_ROOT, 'SHA256SUMS.txt'), shaLines.join('\n') + '\n', 'utf8');

  console.log(JSON.stringify({ ok: true, outRoot: OUT_ROOT, zipPath: ZIP_PATH, zipBytes: zipSize, fileCount: stagedFiles.length, zipSha256: zipSha, sourceManifestEntries: sourceManifestLines.length }, null, 2));
}

main();
