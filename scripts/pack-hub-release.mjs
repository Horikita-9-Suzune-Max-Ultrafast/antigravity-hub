#!/usr/bin/env node
/**
 * R2-5 Unified Release Packager (Rev.1 §14.1).
 * Outputs to D:\Antigravity-Outputs\packages\antigravity-hub-r2\r2-final\ (or --out):
 *   1. AntigravityHub-v2.0.0-win-x64.zip (full unified plugin + desktop launcher + install-hub.mjs)
 *   2. AntigravityHub-DesktopOnly-v2.0.0-win-x64.zip (standalone desktop subset)
 *   3. release-manifest.json (exact per-file SHA-256 inventory)
 *   4. SHA256SUMS.txt, ROLLBACK.md, build-info.json
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getHooksTemplate } from '../src/core/hooks-mode.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseCli(argv, defaultVersion = '2.0.0') {
  const out = {
    outDir: 'D:\\Antigravity-Outputs\\packages\\antigravity-hub-r2\\r2-final',
    version: defaultVersion,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) out.outDir = path.resolve(argv[++i]);
    else if (a.startsWith('--out=')) out.outDir = path.resolve(a.slice(6));
    else if (a === '--version' && argv[i + 1]) out.version = argv[++i];
    else if (a.startsWith('--version=')) out.version = a.slice(10);
  }
  return out;
}

const FORBIDDEN_RE = /(?:^|\/)(?:node_modules|\.git)(?:\/|$)|\.sqlite(?:-wal|-shm)?$|\.jsonl$|\.lock$|prefs\.json$|config\.json$|\.env$/i;

function isAllowedTemplateFile(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  return norm === 'mcp_config.template.json';
}

function isForbiddenFile(relPath) {
  if (isAllowedTemplateFile(relPath)) return false;
  return FORBIDDEN_RE.test(relPath);
}

function sha256File(fp) {
  return crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
}

function copyTreeFiltered(src, dst, { excludeNames = new Set(['node_modules', '.git']) } = {}) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || excludeNames.has(ent.name)) continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTreeFiltered(s, d, { excludeNames });
    else if (ent.isFile() && !isForbiddenFile(ent.name)) fs.copyFileSync(s, d);
  }
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(full, base));
    else if (ent.isFile()) out.push({ full, rel: path.relative(base, full).replace(/\\/g, '/') });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function buildManifest(stageDir, { name, version, kind }) {
  const files = {};
  for (const f of listFiles(stageDir)) {
    if (f.rel === 'release-manifest.json') continue;
    if (isForbiddenFile(f.rel)) throw new Error(`Forbidden file leaked into stage: ${f.rel}`);
    files[f.rel] = sha256File(f.full);
  }
  const manifest = {
    schemaVersion: 1,
    name,
    version,
    kind,
    zeroNodeModules: true,
    fileCount: Object.keys(files).length,
    builtAt: new Date().toISOString(),
    files,
  };
  fs.writeFileSync(path.join(stageDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

function writeDesktopLaunchers(stageDir) {
  const cmd = `@echo off\r\nsetlocal\r\nnode --no-warnings "%~dp0bin\\hub-monitor.mjs" --desktop-host --launch-origin=external %*\r\n`;
  const vbs = `Set sh = CreateObject("WScript.Shell")\r\nSet fso = CreateObject("Scripting.FileSystemObject")\r\ndir = fso.GetParentFolderName(WScript.ScriptFullName)\r\nsh.Run "node --no-warnings """ & dir & "\\bin\\hub-monitor.mjs"" --desktop-host --launch-origin=external", 0, False\r\n`;
  fs.writeFileSync(path.join(stageDir, 'Launch-AntigravityHub.cmd'), cmd, 'utf8');
  fs.writeFileSync(path.join(stageDir, 'Launch-AntigravityHub.vbs'), vbs, 'utf8');
}

function quotePsSingle(val) {
  return `'${String(val ?? '').replace(/'/g, "''")}'`;
}

function zipDir(srcDir, zipPath) {
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  const ps = `Compress-Archive -Path ${quotePsSingle(`${srcDir}\\*`)} -DestinationPath ${quotePsSingle(zipPath)} -CompressionLevel Optimal -Force`;
  execFileSync('pwsh.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 60000 });
  return { zipPath, bytes: fs.statSync(zipPath).size, sha256: sha256File(zipPath) };
}

function runGit(cmd) {
  try { return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return 'unknown'; }
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const pluginManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin', 'plugin.json'), 'utf8'));
  const cli = parseCli(process.argv.slice(2), pkg.version);
  if (cli.version !== pkg.version) {
    throw new Error(`Version mismatch: --version=${cli.version} != package.json version=${pkg.version}`);
  }
  if (pluginManifest.version !== pkg.version) {
    throw new Error(`Version mismatch: plugin/plugin.json version=${pluginManifest.version} != package.json version=${pkg.version}`);
  }
  const storeSrc = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'core', 'store.mjs'), 'utf8');
  const appVerMatch = /export const APP_VERSION = '([^']+)'/.exec(storeSrc);
  if (!appVerMatch || appVerMatch[1] !== pkg.version) {
    throw new Error(`Version mismatch: APP_VERSION=${appVerMatch?.[1] || 'missing'} != package.json version=${pkg.version}`);
  }
  fs.mkdirSync(cli.outDir, { recursive: true });

  // 0. Deterministic full UI build into a clean staging directory (zero stale dist contamination)
  const { buildAllUi } = await import('../src/ui/build-ui.mjs');
  const freshDistDir = path.join(cli.outDir, `.ui-build-${Date.now()}`);
  let uiResults;
  try {
    uiResults = await buildAllUi({ outDir: freshDistDir });
    const builtDashHtml = fs.readFileSync(path.join(freshDistDir, 'dashboard.html'), 'utf8');
    if (!builtDashHtml.includes('.ctx-relay-tick') || !builtDashHtml.includes('.follow-seg-btn')) {
      throw new Error('Deterministic dashboard.html is missing required monitor-addon.css rules (.ctx-relay-tick / .follow-seg-btn)');
    }
    // Sync repo dist/ with the same deterministic build outputs
    fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
    for (const name of ['dashboard.html', 'monitor.html', 'steps.html', 'prompts.html', 'probe-monitor.html']) {
      const built = path.join(freshDistDir, name);
      if (fs.existsSync(built)) fs.copyFileSync(built, path.join(ROOT, 'dist', name));
    }

    // 1. Unified full package stage
    const fullStage = path.join(cli.outDir, `AntigravityHub-v${cli.version}`);
    fs.rmSync(fullStage, { recursive: true, force: true });
    fs.mkdirSync(fullStage, { recursive: true });

    // Keep plugin/mcp_config.template.json so install-hub.mjs deterministically renders target-bound mcp_config.json
    copyTreeFiltered(path.join(ROOT, 'plugin'), fullStage);
    // Normalize shipped hooks.json to canonical LF (26 bytes) so toggle ON->OFF round-trips byte-identically
    fs.writeFileSync(path.join(fullStage, 'hooks.json'), getHooksTemplate('off', { relayEnabled: false, eol: '\n' }), 'utf8');
    const tplPath = path.join(fullStage, 'mcp_config.template.json');
    if (!fs.existsSync(tplPath)) {
      throw new Error('Unified package is missing plugin/mcp_config.template.json');
    }
    const tplText = fs.readFileSync(tplPath, 'utf8');
    if (!tplText.includes('{{SERVER_PATH}}')) {
      throw new Error('mcp_config.template.json is missing {{SERVER_PATH}} placeholder');
    }
    JSON.parse(tplText);

    copyTreeFiltered(path.join(ROOT, 'src', 'core'), path.join(fullStage, 'src', 'core'));
    copyTreeFiltered(path.join(ROOT, 'src', 'adapters'), path.join(fullStage, 'src', 'adapters'));
    copyTreeFiltered(path.join(ROOT, 'src', 'mcp'), path.join(fullStage, 'src', 'mcp'));
    copyTreeFiltered(path.join(ROOT, 'src', 'standalone'), path.join(fullStage, 'src', 'standalone'));
    copyTreeFiltered(path.join(ROOT, 'bin'), path.join(fullStage, 'bin'));
    fs.mkdirSync(path.join(fullStage, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts', 'install-hub.mjs'), path.join(fullStage, 'scripts', 'install-hub.mjs'));
    fs.mkdirSync(path.join(fullStage, 'dist'), { recursive: true });
    for (const name of ['dashboard.html', 'monitor.html', 'steps.html', 'prompts.html']) {
      const src = path.join(freshDistDir, name);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(fullStage, 'dist', name));
    }
    const runtimePkg = {
      name: 'antigravity-hub',
      version: cli.version,
      type: 'module',
      private: true,
      engines: { node: '>=24.0.0' },
    };
    fs.writeFileSync(path.join(fullStage, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8');
    writeDesktopLaunchers(fullStage);
    const fullManifest = buildManifest(fullStage, { name: 'antigravity-hub', version: cli.version, kind: 'unified' });

    // 2. Desktop-only subset stage (must stay independent of MCP config)
    const deskStage = path.join(cli.outDir, `AntigravityHub-DesktopOnly-v${cli.version}`);
    fs.rmSync(deskStage, { recursive: true, force: true });
    fs.mkdirSync(deskStage, { recursive: true });
    copyTreeFiltered(path.join(ROOT, 'src', 'core'), path.join(deskStage, 'src', 'core'));
    copyTreeFiltered(path.join(ROOT, 'src', 'standalone'), path.join(deskStage, 'src', 'standalone'));
    fs.mkdirSync(path.join(deskStage, 'bin'), { recursive: true });
    for (const b of ['hub-monitor.mjs', 'hub-daemon.mjs']) {
      fs.copyFileSync(path.join(ROOT, 'bin', b), path.join(deskStage, 'bin', b));
    }
    fs.mkdirSync(path.join(deskStage, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(freshDistDir, 'monitor.html'), path.join(deskStage, 'dist', 'monitor.html'));
    fs.writeFileSync(path.join(deskStage, 'package.json'), JSON.stringify({ ...runtimePkg, name: 'antigravity-hub-desktop' }, null, 2) + '\n', 'utf8');
    writeDesktopLaunchers(deskStage);
    if (fs.existsSync(path.join(deskStage, 'mcp_config.json')) || fs.existsSync(path.join(deskStage, 'mcp_config.template.json'))) {
      throw new Error('DesktopOnly package must not include MCP config files');
    }
    const deskManifest = buildManifest(deskStage, { name: 'antigravity-hub-desktop', version: cli.version, kind: 'desktop-only' });

    // 3. Zip both packages
    const fullZip = zipDir(fullStage, path.join(cli.outDir, `AntigravityHub-v${cli.version}-win-x64.zip`));
    const deskZip = zipDir(deskStage, path.join(cli.outDir, `AntigravityHub-DesktopOnly-v${cli.version}-win-x64.zip`));

    // 4. Write root metadata & ROLLBACK.md & SHA256SUMS.txt
    const rollbackMd = `# Antigravity Hub v${cli.version} Rollback Guide\n\n` +
      `Run:\n\`\`\`powershell\nnode scripts/install-hub.mjs --rollback --backup <backupDir> --target <installDir> --data-dir <dataDir>\n\`\`\`\n\n` +
      `- Restores program files (including prior \`mcp_config.json\`) and prior \`config.json\` (saves \`config.v2-before-rollback.json\`).\n` +
      `- NEVER deletes or overwrites \`projects/\`, \`reviews/\`, \`governance/\`, \`prompts/\`, \`wallpapers/\`, \`appearance/\`, or \`i18n/\`.\n`;
    fs.writeFileSync(path.join(cli.outDir, 'ROLLBACK.md'), rollbackMd, 'utf8');
    fs.writeFileSync(path.join(cli.outDir, 'release-manifest.json'), JSON.stringify(fullManifest, null, 2), 'utf8');

    const uiDigests = {};
    for (const name of ['dashboard.html', 'monitor.html', 'steps.html', 'prompts.html']) {
      const p = path.join(freshDistDir, name);
      if (fs.existsSync(p)) {
        uiDigests[name] = { bytes: fs.statSync(p).size, sha256: sha256File(p) };
      }
    }

    const buildInfo = {
      version: cli.version,
      packageVersion: pkg.version,
      pluginVersion: pluginManifest.version,
      builtAt: new Date().toISOString(),
      gitBranch: runGit('git branch --show-current'),
      gitHead: runGit('git rev-parse HEAD'),
      nodeVersion: process.version,
      uiArtifacts: uiDigests,
      unifiedZip: { file: path.basename(fullZip.zipPath), bytes: fullZip.bytes, sha256: fullZip.sha256, fileCount: fullManifest.fileCount },
      desktopOnlyZip: { file: path.basename(deskZip.zipPath), bytes: deskZip.bytes, sha256: deskZip.sha256, fileCount: deskManifest.fileCount },
    };
    fs.writeFileSync(path.join(cli.outDir, 'build-info.json'), JSON.stringify(buildInfo, null, 2), 'utf8');

    const sums = [
      `${fullZip.sha256}  ${path.basename(fullZip.zipPath)}`,
      `${deskZip.sha256}  ${path.basename(deskZip.zipPath)}`,
      `${sha256File(path.join(cli.outDir, 'release-manifest.json'))}  release-manifest.json`,
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(cli.outDir, 'SHA256SUMS.txt'), sums, 'utf8');

    console.log(JSON.stringify({ ok: true, outDir: cli.outDir, buildInfo }, null, 2));
  } finally {
    fs.rmSync(freshDistDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
