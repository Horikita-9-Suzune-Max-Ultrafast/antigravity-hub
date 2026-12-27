import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeConfig, saveConfig } from '../src/core/config.mjs';
import {
  PopoutServerManager,
  buildPopoutLaunchOpts,
  buildWinHostCliArgs,
  parseHostStateLine,
  extractHostCSharpSource,
  ensureCompiledWinHostExe,
} from '../src/core/popout-server.mjs';
import { maybeAutoLaunchPopoutOnStartup } from '../src/mcp/server.mjs';
import { handleConfigManage, releaseLegacyWindowLock } from '../src/mcp/handlers/config.mjs';
import { createNativeChromeModule } from '../src/ui/modules/native-chrome.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('v1.7.1 config sanitizes miniBarPosition, maximized, flush y=0, negative multi-monitor coords, and rejects null/sentinel', () => {
  const def = sanitizeConfig({});
  assert.equal(def.popout.miniBarPosition, null);
  assert.equal(def.popout.maximized, false);

  const custom = sanitizeConfig({
    popout: {
      windowMode: 'minibar',
      size: '853x559',
      position: { x: -1200, y: 120 },
      miniBarPosition: { x: 727, y: 0 },
      orbPosition: { x: null, y: null },
      alwaysOnTop: false,
      maximized: true,
    },
  });
  assert.deepEqual(custom.popout.position, { x: -1200, y: 120 });
  assert.deepEqual(custom.popout.miniBarPosition, { x: 727, y: 0 });
  assert.equal(custom.popout.orbPosition, null);
  assert.equal(custom.popout.alwaysOnTop, false);
  assert.equal(custom.popout.maximized, true);

  const sentinel = sanitizeConfig({
    popout: {
      position: { x: -99999, y: -99999 },
      miniBarPosition: { x: '', y: 0 },
    },
  });
  assert.equal(sentinel.popout.position, null);
  assert.equal(sentinel.popout.miniBarPosition, null);
});

test('v1.7.1 buildPopoutLaunchOpts & buildWinHostCliArgs forward full tri-state geometry and flags', () => {
  const cfg = sanitizeConfig({
    popout: {
      size: '853x559',
      windowMode: 'minibar',
      position: { x: 1120, y: 90 },
      miniBarPosition: { x: 727, y: 0 },
      orbPosition: { x: 364, y: 38 },
      alwaysOnTop: true,
      maximized: false,
    },
  });
  const opts = buildPopoutLaunchOpts(cfg, { theme: 'dark', forceNew: true });
  assert.equal(opts.windowMode, 'minibar');
  assert.equal(opts.size, '853x559');
  assert.deepEqual(opts.position, { x: 1120, y: 90 });
  assert.deepEqual(opts.miniBarPosition, { x: 727, y: 0 });
  assert.deepEqual(opts.orbPosition, { x: 364, y: 38 });
  assert.equal(opts.alwaysOnTop, true);
  assert.equal(opts.maximized, false);
  assert.equal(opts.theme, 'dark');
  assert.equal(opts.forceNew, true);

  const cli = buildWinHostCliArgs({
    nativeUrl: 'http://127.0.0.1:4321/?token=abc&native=1',
    width: 853,
    height: 559,
    ...opts,
    userDataDir: 'D:\\temp\\wv2',
  });
  const flagMap = new Map();
  for (let i = 0; i < cli.length; i += 2) {
    flagMap.set(cli[i], cli[i + 1]);
  }
  assert.equal(flagMap.get('-Mode'), 'minibar');
  assert.equal(flagMap.get('-Width'), '853');
  assert.equal(flagMap.get('-Height'), '559');
  assert.equal(flagMap.get('-PosX'), '1120');
  assert.equal(flagMap.get('-PosY'), '90');
  assert.equal(flagMap.get('-MiniBarX'), '727');
  assert.equal(flagMap.get('-MiniBarY'), '0');
  assert.equal(flagMap.get('-OrbX'), '364');
  assert.equal(flagMap.get('-OrbY'), '38');
  assert.equal(flagMap.get('-TopMost'), '1');
  assert.equal(flagMap.get('-Maximized'), '0');
  assert.equal(flagMap.get('-Theme'), 'dark');
});

test('v1.7.1 parseHostStateLine parses STATE JSON accurately and never coerces null coords to 0', () => {
  assert.equal(parseHostStateLine('READY:12345'), null);
  assert.equal(parseHostStateLine('STATE:{bad json'), null);

  const parsed = parseHostStateLine(
    'STATE:{"mode":"minibar","pinned":true,"maximized":false,"logicalWidth":853,"logicalHeight":559,"x":null,"y":null,"miniBarX":727,"miniBarY":0,"orbX":364,"orbY":38,"closing":true}'
  );
  assert.ok(parsed);
  assert.equal(parsed.closing, true);
  assert.equal(parsed.patch.windowMode, 'minibar');
  assert.equal(parsed.patch.alwaysOnTop, true);
  assert.equal(parsed.patch.maximized, false);
  assert.equal(parsed.patch.size, '853x559');
  assert.equal(parsed.patch.position, undefined);
  assert.deepEqual(parsed.patch.miniBarPosition, { x: 727, y: 0 });
  assert.deepEqual(parsed.patch.orbPosition, { x: 364, y: 38 });
});

test('v1.7.1 startup auto-launch and manual open_popout forward windowMode, miniBarPosition, orbPosition, and maximized', async () => {
  const dataDir = makeTempDir('ctx-v171-launch-');
  const launchedCalls = [];
  const fakePopout = {
    hasActiveClient: () => false,
    getStatus: () => ({ running: false }),
    launchWindow: async (opts) => {
      launchedCalls.push(opts);
      return { running: true, launched: true, ...opts };
    },
  };

  try {
    saveConfig(
      {
        popout: {
          autoLaunchOnStartup: true,
          windowMode: 'minibar',
          size: '853x559',
          position: { x: 900, y: 80 },
          miniBarPosition: { x: 727, y: 0 },
          orbPosition: { x: 364, y: 38 },
          alwaysOnTop: true,
          maximized: true,
        },
      },
      { dataDir }
    );

    const autoRes = await maybeAutoLaunchPopoutOnStartup({
      popout: fakePopout,
      options: { dataDir, enableStartupAutoPopout: true },
      ppid: 44444,
      env: {},
    });
    assert.equal(autoRes.launched, true);
    assert.equal(launchedCalls.length, 1);
    assert.equal(launchedCalls[0].windowMode, 'minibar');
    assert.equal(launchedCalls[0].size, '853x559');
    assert.deepEqual(launchedCalls[0].position, { x: 900, y: 80 });
    assert.deepEqual(launchedCalls[0].miniBarPosition, { x: 727, y: 0 });
    assert.deepEqual(launchedCalls[0].orbPosition, { x: 364, y: 38 });
    assert.equal(launchedCalls[0].maximized, true);

    await handleConfigManage(
      { action: 'open_popout', theme: 'dark', forceNew: false },
      { options: { dataDir }, popout: fakePopout, invalidateActiveConvCache: () => {}, clearUiHtmlCache: () => {} }
    );
    assert.equal(launchedCalls.length, 2);
    assert.equal(launchedCalls[1].windowMode, 'minibar');
    assert.deepEqual(launchedCalls[1].miniBarPosition, { x: 727, y: 0 });
    assert.deepEqual(launchedCalls[1].orbPosition, { x: 364, y: 38 });
    assert.equal(launchedCalls[1].theme, 'dark');
  } finally {
    releaseLegacyWindowLock(fakePopout);
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('v1.7.1 PopoutServerManager debounces normal STATE updates and flushes closing snapshot immediately', async () => {
  const saved = [];
  const mgr = new PopoutServerManager({
    getHtml: () => '<html></html>',
    handleAppTool: async () => ({}),
    onHostState: (patch) => saved.push(patch),
  });

  mgr._queueHostStatePersist(
    parseHostStateLine(
      'STATE:{"mode":"console","pinned":true,"maximized":false,"logicalWidth":600,"logicalHeight":700,"x":100,"y":50,"miniBarX":727,"miniBarY":0,"orbX":null,"orbY":null,"closing":false}'
    ),
    { immediate: false }
  );
  assert.equal(saved.length, 0);

  // Closing update merges and flushes synchronously
  mgr._queueHostStatePersist(
    parseHostStateLine(
      'STATE:{"mode":"minibar","pinned":true,"maximized":false,"logicalWidth":853,"logicalHeight":700,"x":100,"y":50,"miniBarX":727,"miniBarY":0,"orbX":364,"orbY":38,"closing":true}'
    ),
    { immediate: true }
  );
  assert.equal(saved.length, 1);
  assert.equal(saved[0].windowMode, 'minibar');
  assert.equal(saved[0].size, '853x700');
  assert.deepEqual(saved[0].miniBarPosition, { x: 727, y: 0 });
  assert.deepEqual(saved[0].orbPosition, { x: 364, y: 38 });

  await mgr.stop();
});

test('v1.7.1 native-chrome syncs host:state into memory config and stores minibar drags in miniBarPosition', () => {
  const st = {
    windowMode: 'console',
    windowCollapsed: false,
    windowPinned: true,
    windowMaximized: false,
    dpiScale: 1,
    sizeMoveActive: false,
    config: {
      popout: {
        size: '460x720',
        windowMode: 'console',
        alwaysOnTop: true,
        maximized: false,
        position: { x: 900, y: 80 },
      },
    },
  };
  const savedPatches = [];
  const chrome = createNativeChromeModule({
    state: st,
    tr: (k) => k,
    getUiLang: () => 'zh-CN',
    isNativePopout: true,
    persistConfigPatch: async (p) => { savedPatches.push(p); },
    showToast: () => {},
    postMsg: () => {},
  });

  const prevDoc = globalThis.document;
  globalThis.document = {
    body: { dataset: {}, classList: { toggle: () => {} } },
    getElementById: () => null,
  };
  try {
    chrome.handleHostMessage({
      type: 'host:state',
      mode: 'minibar',
      pinned: false,
      maximized: false,
      dpiScale: 1.25,
      logicalWidth: 853,
      expandedHeight: 559,
    });
    assert.equal(st.windowMode, 'minibar');
    assert.equal(st.windowPinned, false);
    assert.equal(st.config.popout.windowMode, 'minibar');
    assert.equal(st.config.popout.alwaysOnTop, false);
    assert.equal(st.config.popout.size, '853x559');

    chrome.handleHostMessage({
      type: 'host:sizemove',
      active: false,
      mode: 'minibar',
      logicalWidth: 853,
      logicalHeight: 40,
      x: 727,
      y: 0,
    });
    assert.equal(savedPatches.length, 1);
    assert.deepEqual(savedPatches[0].popout.miniBarPosition, { x: 727, y: 0 });
    assert.equal(savedPatches[0].popout.position, undefined);
    assert.equal(savedPatches[0].popout.size, '853x559');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('v1.7.1 win-floating-host.ps1 supports per-mode positions, flush edge docking, monitor DPI, closing STATE, and compiles cleanly', () => {
  const hostScriptPath = path.resolve('src/core/win-floating-host.ps1');
  const hostSrc = fs.readFileSync(hostScriptPath, 'utf8');
  const csharp = extractHostCSharpSource(hostScriptPath);

  for (const token of [
    'MiniBarX',
    'MiniBarY',
    'Maximized',
    'ResolveDpiScaleForPoint',
    'MonitorFromPoint',
    'GetDpiForMonitor',
    'EmitPersistentState',
    'OnFormClosing',
    '_savedMiniBarLocation',
    '_sharedLogicalWidth',
    '_expandedLogicalHeight',
    'STATE:',
  ]) {
    assert.ok(hostSrc.includes(token), `win-floating-host.ps1 missing v1.7.1 primitive: ${token}`);
  }
  assert.equal(hostSrc.includes('int margin = _windowMode == WindowMode.Orb ? 8 : 12;'), false);
  assert.ok(csharp && csharp.includes('"MiniBarX"') && csharp.includes('"Maximized"'));

  if (process.platform === 'win32') {
    const dataDir = makeTempDir('ctx-v171-csc-');
    try {
      const exe = ensureCompiledWinHostExe({ dataDir });
      assert.ok(exe && fs.existsSync(exe), 'updated v1.7.1 Win32 host C# must compile cleanly with csc.exe');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});
