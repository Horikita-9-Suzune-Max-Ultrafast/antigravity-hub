import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

export const MAX_UI_BUNDLE_BYTES = 665_600; // 650 KiB hard gate (R2 unified dual-host dashboard per Rev.1 §8.1)

const HTML_INCLUDE_RE = /<!--\s*INCLUDE:([a-zA-Z0-9._/-]+)\s*-->/g;
const CSS_INCLUDE_RE = /\/\*\s*INCLUDE:([a-zA-Z0-9._/-]+)\s*\*\//g;

export function resolveCssIncludes(css, baseDir, seen = new Set()) {
  const rootDir = path.resolve(baseDir);
  return String(css || '').replace(CSS_INCLUDE_RE, (_, rawRel) => {
    const relPath = String(rawRel || '').trim();
    const resolved = path.resolve(rootDir, relPath);
    const relCheck = path.relative(rootDir, resolved);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`Unsafe CSS include path outside UI root: ${relPath}`);
    }
    if (seen.has(resolved)) {
      throw new Error(`Circular CSS include detected: ${relPath}`);
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Missing CSS partial: ${relPath}`);
    }
    const nextSeen = new Set(seen);
    nextSeen.add(resolved);
    return resolveCssIncludes(fs.readFileSync(resolved, 'utf8'), path.dirname(resolved), nextSeen);
  });
}

export function resolveHtmlIncludes(html, baseDir, seen = new Set(), rootBoundary = null) {
  const curDir = path.resolve(baseDir);
  const boundaryDir = path.resolve(rootBoundary || baseDir);
  return String(html || '').replace(HTML_INCLUDE_RE, (_, rawRel) => {
    const relPath = String(rawRel || '').trim();
    const resolved = path.resolve(curDir, relPath);
    const relCheck = path.relative(boundaryDir, resolved);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new Error(`Unsafe HTML include path outside UI root: ${relPath}`);
    }
    if (seen.has(resolved)) {
      throw new Error(`Circular HTML include detected: ${relPath}`);
    }
    if (!fs.existsSync(resolved)) {
      throw new Error(`Missing HTML partial: ${relPath}`);
    }
    const nextSeen = new Set(seen);
    nextSeen.add(resolved);
    return resolveHtmlIncludes(fs.readFileSync(resolved, 'utf8'), path.dirname(resolved), nextSeen, boundaryDir);
  });
}

function minifyHtmlTemplate(html) {
  const preserved = [];
  const masked = html.replace(/<(pre|textarea|script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, (match, tag) => {
    const cleaned =
      tag.toLowerCase() === 'svg'
        ? match
            .replace(/<!--[\s\S]*?-->/g, '')
            .replace(/>\s+</g, '><')
            .replace(/\s{2,}/g, ' ')
            .trim()
        : match;
    const idx = preserved.push(cleaned) - 1;
    return `\u0000PRESERVE_${idx}\u0000`;
  });

  const compacted = masked
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, (tag) => {
      let t = tag;
      if (/\bdata-i18n-title="/.test(t)) t = t.replace(/\s+title="[^"]*"/g, '');
      if (/\bdata-i18n-placeholder="/.test(t)) t = t.replace(/\s+placeholder="[^"]*"/g, '');
      if (/\bdata-i18n-aria="/.test(t)) t = t.replace(/\s+aria-label="[^"]*"/g, '');
      t = t.replace(/\s+style="([^"]*)"/g, (_, s) => ` style="${s.replace(/\s*([:;])\s*/g, '$1').replace(/;+$/, '')}"`);
      // Strip redundant self-closing slash on HTML void elements (SVGs are already masked)
      t = t.replace(/^<(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)\b([^>]*?)\s*\/>$/i, '<$1$2>');
      // HTML5 unquoted single-token attribute values (keep id/data-*/aria-* quoted for test/selector compatibility)
      t = t.replace(/(\s(?:class|type|role|name|value|for|target|rel|width|height|min|max|step|tabindex|autocomplete|spellcheck|viewBox|fill|stroke|stroke-width|stroke-linecap|stroke-linejoin|rows|cols|maxlength|minlength))="([A-Za-z0-9._:-]+)"/g, '$1=$2');
      t = t.replace(/\s+data-i18n="([A-Za-z0-9._-]+)"/g, ' data-i18n=$1');
      t = t.replace(/\s+data-i18n-(title|placeholder|aria)="([A-Za-z0-9._-]+)"/g, ' data-i18n-$1=$2');
      t = t.replace(/\s+aria-hidden="true"/g, ' aria-hidden=true');
      return t;
    })
    .replace(/(<[^>]*\bdata-i18n=(?:"[^"]+"|[A-Za-z0-9._:-]+)[^>]*>)[^<]+(<\/(?:span|div|button|p|h[1-6]|th|label|option|strong|li|a)>)/g, '$1$2')
    .replace(/>[ \t]*\r?\n[ \t]*</g, '><')
    .replace(/>[ \t]*\r?\n[ \t]*/g, '>')
    .replace(/[ \t]*\r?\n[ \t]*</g, '<')
    .replace(/[ \t]*\r?\n[ \t]*/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  return compacted.replace(/\u0000PRESERVE_(\d+)\u0000/g, (_, idx) => preserved[Number(idx)]);
}

export async function buildUi(options = {}) {
  const uiDir = options.uiDir || path.join(PROJECT_ROOT, 'src', 'ui');
  const entryPoint = options.entryPoint || path.join(uiDir, 'app.mjs');
  const outPath = options.outPath || path.join(PROJECT_ROOT, 'dist', 'dashboard.html');
  const maxBytes = options.maxBytes ?? MAX_UI_BUNDLE_BYTES;

  const entrySrc = fs.existsSync(entryPoint) ? fs.readFileSync(entryPoint, 'utf8') : '';
  const nativeClientPath = path.join(uiDir, 'core', 'mcp-app-client.mjs');
  const usesLegacyExtApps =
    !options.disableLegacyAlias &&
    /@modelcontextprotocol\/ext-apps/.test(entrySrc) &&
    fs.existsSync(nativeClientPath);

  function compactHtmlTemplateQuasis(src) {
    // Safely compact whitespace ONLY inside HTML template literal chunks containing markup tags
    // (never touches JS code, comments, or plain-text prompts without HTML closing tags)
    let out = '';
    let i = 0;
    const n = src.length;
    while (i < n) {
      const ch = src[i];
      if (ch === "'" || ch === '"') {
        const q = ch;
        let j = i + 1;
        while (j < n && src[j] !== q) {
          if (src[j] === '\\') j++;
          j++;
        }
        out += src.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        const nl = src.indexOf('\n', i + 2);
        const end = nl === -1 ? n : nl + 1;
        out += src.slice(i, end);
        i = end;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        const end = src.indexOf('*/', i + 2);
        const stop = end === -1 ? n : end + 2;
        out += src.slice(i, stop);
        i = stop;
        continue;
      }
      if (ch === '`') {
        // Scan until matching unescaped backtick (skipping ${...} expressions cleanly)
        let j = i + 1;
        let depth = 0;
        let hasHtmlTag = false;
        const segments = [];
        let segStart = j;
        while (j < n) {
          const c = src[j];
          if (depth === 0) {
            if (c === '\\') {
              j += 2;
              continue;
            }
            if (c === '`') {
              segments.push({ raw: true, text: src.slice(segStart, j) });
              if (/<\/[a-z][a-z0-9-]*>/i.test(src.slice(segStart, j))) hasHtmlTag = true;
              break;
            }
            if (c === '$' && src[j + 1] === '{') {
              const txt = src.slice(segStart, j);
              if (/<\/[a-z][a-z0-9-]*>/i.test(txt)) hasHtmlTag = true;
              segments.push({ raw: true, text: txt });
              depth = 1;
              segStart = j;
              j += 2;
              continue;
            }
            j++;
          } else {
            if (c === "'" || c === '"') {
              const q = c;
              j++;
              while (j < n && src[j] !== q) {
                if (src[j] === '\\') j++;
                j++;
              }
              j++;
              continue;
            }
            if (c === '`') {
              // Nested template literal inside ${...}: skip cleanly
              j++;
              let subDepth = 0;
              while (j < n) {
                if (src[j] === '\\') {
                  j += 2;
                  continue;
                }
                if (subDepth === 0 && src[j] === '`') {
                  j++;
                  break;
                }
                if (src[j] === '$' && src[j + 1] === '{') {
                  subDepth++;
                  j += 2;
                  continue;
                }
                if (subDepth > 0 && src[j] === '}') subDepth--;
                j++;
              }
              continue;
            }
            if (c === '{') depth++;
            else if (c === '}') {
              depth--;
              if (depth === 0) {
                segments.push({ raw: false, text: src.slice(segStart, j + 1) });
                segStart = j + 1;
              }
            }
            j++;
          }
        }
        if (hasHtmlTag && j < n && src[j] === '`') {
          out += '`';
          for (let sIdx = 0; sIdx < segments.length; sIdx++) {
            const seg = segments[sIdx];
            if (seg.raw) {
              let txt = seg.text
                .replace(/<!--[\s\S]*?-->/g, '')
                .replace(/>[ \t]*\r?\n[ \t]*</g, '><')
                .replace(/>[ \t]*\r?\n[ \t]+/g, '>')
                .replace(/[ \t]*\r?\n[ \t]+</g, '<')
                .replace(/[ \t]*\r?\n[ \t]+/g, ' ')
                .replace(/[ \t]{2,}/g, ' ')
                .replace(/\btype="button"/g, 'type=button')
                .replace(/\baria-hidden="true"/g, 'aria-hidden=true');
              if (sIdx === 0) txt = txt.replace(/^[ \t\r\n]+</, '<');
              if (sIdx === segments.length - 1) txt = txt.replace(/>[ \t\r\n]+$/, '>');
              out += txt;
            } else {
              out += compactHtmlTemplateQuasis(seg.text);
            }
          }
          out += '`';
        } else {
          out += src.slice(i, j + 1);
        }
        i = j + 1;
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  }

  function packBilingualDictionaries(zhDict, enDict, label = 'i18n') {
    // Build-time greedy lossless phrase-dictionary compression for the prefix-packed bilingual tree.
    // Uses up to 336 unescaped Latin Extended-A/B chars (U+0100..U+024F, 2 UTF-8 bytes each) unused in zh-CN/en UI strings.
    const allKeys = [...new Set([...Object.keys(zhDict), ...Object.keys(enDict)])];
    const keySet = new Set(allKeys);
    // Guard against prefix collisions (e.g. both "a.b" and "a.b.c" existing)
    for (const k of allKeys) {
      const parts = k.split('.');
      for (let i = 1; i < parts.length; i++) {
        if (keySet.has(parts.slice(0, i).join('.'))) {
          return null;
        }
      }
    }
    const rawLeaves = allKeys.map((k) => {
      const zh = zhDict[k] ?? enDict[k];
      const en = enDict[k] ?? zhDict[k];
      return zh === en ? zh : `${zh}\b${en}`;
    });
    const corpusHasMarker = rawLeaves.some((s) => /[\u0100-\u02bf]/.test(s));
    const TOKENS = [];
    let working = rawLeaves.slice();
    if (!corpusHasMarker) {
      const MAX_TOKENS = 440;
      for (let slot = 0; slot < MAX_TOKENS; slot++) {
        const counts = new Map();
        for (const s of working) {
          const n = s.length;
          for (let i = 0; i < n; i++) {
            const ch = s.charCodeAt(i);
            if (ch === 8 || (ch >= 0x0100 && ch <= 0x02bf)) continue;
            const maxLen = Math.min(20, n - i);
            const startLen = ch >= 0x0800 ? 1 : 2;
            for (let len = startLen; len <= maxLen; len++) {
              const endCh = s.charCodeAt(i + len - 1);
              if (endCh === 8 || (endCh >= 0x0100 && endCh <= 0x02bf)) break;
              const sub = s.slice(i, i + len);
              counts.set(sub, (counts.get(sub) || 0) + 1);
            }
          }
        }
        let bestSub = '';
        let bestGain = 0;
        for (const [sub, cnt] of counts) {
          if (cnt < 2) continue;
          const bLen = Buffer.byteLength(sub, 'utf8');
          if (bLen < 3) continue;
          const gain = (bLen - 2) * cnt - (bLen + 3);
          if (gain > bestGain) {
            bestGain = gain;
            bestSub = sub;
          }
        }
        if (!bestSub || bestGain <= 3) break;
        const code = String.fromCharCode(0x0100 + TOKENS.length);
        TOKENS.push(bestSub);
        working = working.map((s) => (s.includes(bestSub) ? s.split(bestSub).join(code) : s));
      }
    }
    if (TOKENS.length > 0) {
      const decodeCheck = (s) => s.replace(/[\u0100-\u02bf]/g, (c) => TOKENS[c.charCodeAt(0) - 256]);
      for (let idx = 0; idx < working.length; idx++) {
        if (decodeCheck(working[idx]) !== rawLeaves[idx]) {
          throw new Error(`${label} token packing round-trip mismatch at key ${allKeys[idx]}`);
        }
      }
    }
    const tree = {};
    for (let kIdx = 0; kIdx < allKeys.length; kIdx++) {
      const k = allKeys[kIdx];
      const leaf = working[kIdx];
      const parts = k.split('.');
      let cur = tree;
      for (let idx = 0; idx < parts.length - 1; idx++) {
        if (!cur[parts[idx]] || typeof cur[parts[idx]] !== 'object') cur[parts[idx]] = {};
        cur = cur[parts[idx]];
      }
      cur[parts[parts.length - 1]] = leaf;
    }
    const serializeTree = (node) => {
      if (typeof node === 'string') return JSON.stringify(node);
      const parts = [];
      for (const [k, v] of Object.entries(node)) {
        const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
        parts.push(`${key}:${serializeTree(v)}`);
      }
      return `{${parts.join(',')}}`;
    };
    return { tokensJson: JSON.stringify(TOKENS), treeJs: serializeTree(tree) };
  }

  const compactHtmlLiteralsPlugin = {
    name: 'compact-ui-html-literals',
    setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/]ui[\\/]i18n-ui\.mjs$/ }, async (args) => {
        const src = fs.readFileSync(args.path, 'utf8');
        const m = src.match(/const ZH_CN\s*=\s*\{[\s\S]*?\r?\n\};\s*\r?\nconst EN\s*=\s*\{[\s\S]*?\r?\n\};/);
        if (m) {
          const mod = await import(`${pathToFileURL(args.path).href}?v=${Date.now()}`);
          const dicts = mod.UI_DICTIONARIES;
          if (dicts?.['zh-CN'] && dicts?.en) {
            const packed = packBilingualDictionaries(dicts['zh-CN'], dicts.en, 'i18n-ui');
            if (packed) {
              const packedCode =
                `const _T=${packed.tokensJson},_P=${packed.treeJs};` +
                `const ZH_CN={},EN={};` +
                `const _d=(s)=>s.replace(/[\\u0100-\\u02bf]/g,(c)=>_T[c.charCodeAt(0)-256]);` +
                `(function u(o,p){for(const k in o){const v=o[k],f=p?p+'.'+k:k;if(typeof v==='string'){const d=_d(v),i=d.indexOf('\\b');if(i<0){ZH_CN[f]=EN[f]=d}else{ZH_CN[f]=d.slice(0,i);EN[f]=d.slice(i+1)}}else u(v,f)}})(_P,'');`;
              return { contents: src.replace(m[0], () => packedCode), loader: 'js' };
            }
          }
        }
        return { contents: src, loader: 'js' };
      });
      build.onLoad({ filter: /[\\/]src[\\/]ui[\\/]monitor[\\/]i18n\.mjs$/ }, async (args) => {
        const src = fs.readFileSync(args.path, 'utf8');
        const m = src.match(/const DICT\s*=\s*\{[\s\S]*?\r?\n\};/);
        if (m) {
          const mod = await import(`${pathToFileURL(args.path).href}?v=${Date.now()}`);
          const dicts = mod.MONITOR_DICTIONARIES;
          if (dicts?.['zh-CN'] && dicts?.['en-US']) {
            const packed = packBilingualDictionaries(dicts['zh-CN'], dicts['en-US'], 'monitor-i18n');
            if (packed) {
              const packedCode =
                `const _T=${packed.tokensJson},_P=${packed.treeJs};` +
                `const _Z={},_E={};` +
                `const _d=(s)=>s.replace(/[\\u0100-\\u02bf]/g,(c)=>_T[c.charCodeAt(0)-256]);` +
                `(function u(o,p){for(const k in o){const v=o[k],f=p?p+'.'+k:k;if(typeof v==='string'){const d=_d(v),i=d.indexOf('\\b');if(i<0){_Z[f]=_E[f]=d}else{_Z[f]=d.slice(0,i);_E[f]=d.slice(i+1)}}else u(v,f)}})(_P,'');` +
                `const DICT={'zh-CN':_Z,'en-US':_E};`;
              return { contents: src.replace(m[0], () => packedCode), loader: 'js' };
            }
          }
        }
        return { contents: src, loader: 'js' };
      });
      build.onLoad({ filter: /[\\/]src[\\/]ui[\\/].*\.mjs$/ }, (args) => {
        const src = fs.readFileSync(args.path, 'utf8');
        return { contents: compactHtmlTemplateQuasis(src), loader: 'js' };
      });
    },
  };

  const esbuildOpts = {
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    charset: 'utf8',
    minify: true,
    legalComments: 'none',
    metafile: true,
    plugins: [compactHtmlLiteralsPlugin],
  };

  if (usesLegacyExtApps) {
    esbuildOpts.alias = {
      '@modelcontextprotocol/ext-apps': nativeClientPath,
    };
  }

  const bundled = await esbuild.build(esbuildOpts);
  const jsCode = bundled.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

  // Hard gate #1: zero zod runtime residue in bundled UI JavaScript
  if (options.enforceZeroZod !== false && /zod/i.test(jsCode)) {
    throw new Error('Bundled UI JS must contain zero zod runtime references');
  }

  const cssPath = options.cssPath || path.join(uiDir, 'styles.css');
  let rawCss = resolveCssIncludes(fs.readFileSync(cssPath, 'utf8'), path.dirname(cssPath));
  const resolvedExtraCssPaths =
    options.extraCssPaths !== undefined
      ? options.extraCssPaths
      : !options.entryPoint && !options.cssPath
        ? [path.join(uiDir, 'monitor', 'monitor-addon.css')]
        : [];
  if (Array.isArray(resolvedExtraCssPaths)) {
    for (const ep of resolvedExtraCssPaths) {
      if (fs.existsSync(ep)) {
        rawCss += '\n' + resolveCssIncludes(fs.readFileSync(ep, 'utf8'), path.dirname(ep));
      }
    }
  }
  const cssCode = esbuild
    .transformSync(rawCss, { loader: 'css', minify: true, target: ['chrome120'] })
    .code.replace(/(--[a-z0-9-]+):\s+/gi, '$1:')
    .replace(/<\/style>/gi, '<\\/style>');

  const htmlPath = options.htmlPath || path.join(uiDir, 'index.html');
  const rawTemplate = resolveHtmlIncludes(fs.readFileSync(htmlPath, 'utf8'), path.dirname(htmlPath));
  const template = minifyHtmlTemplate(rawTemplate);

  const html = template
    .replace('/* INLINE_STYLES */', () => cssCode)
    .replace('/* INLINE_SCRIPT */', () => jsCode);

  // Verify embedded script parses cleanly as valid JavaScript (guards against template substitution corruption)
  const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
  if (!scriptMatch || !scriptMatch[1].trim()) {
    throw new Error('Bundled UI is missing inline <script> block');
  }
  try {
    // eslint-disable-next-line no-new-func
    new Function(scriptMatch[1]);
  } catch (err) {
    throw new Error(`Bundled UI inline script failed JS syntax validation: ${err.message}`);
  }

  // Verify MCP App CSP compliance (no external scripts/stylesheets)
  if (/<(?:script|link)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(html)) {
    throw new Error('Bundled UI contains external http(s) script/link tags, violating MCP App CSP');
  }

  const byteSize = Buffer.byteLength(html, 'utf8');
  const jsBytes = Buffer.byteLength(jsCode, 'utf8');
  const cssBytes = Buffer.byteLength(cssCode, 'utf8');

  if (byteSize >= 10 * 1024 * 1024) {
    throw new Error(`Bundled UI exceeds 10 MiB MCP App limit (${byteSize} bytes)`);
  }

  // Hard gate #2: <= 475 KiB (486,400 B) single-file HTML budget
  if (options.enforceSizeGate !== false && byteSize > maxBytes) {
    throw new Error(
      `Bundled UI exceeds ${maxBytes} B (${(maxBytes / 1024).toFixed(0)} KiB) budget: got ${byteSize} B (${(byteSize / 1024).toFixed(1)} KiB)`
    );
  }

  if (options.write !== false) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, html, 'utf8');
  }

  return {
    outPath,
    byteSize,
    jsBytes,
    cssBytes,
    metafile: bundled.metafile,
  };
}

export async function buildStepsUi(options = {}) {
  const uiDir = options.uiDir || path.join(PROJECT_ROOT, 'src', 'ui');
  return buildUi({
    ...options,
    uiDir,
    entryPoint: options.entryPoint || path.join(uiDir, 'steps-app.mjs'),
    htmlPath: options.htmlPath || path.join(uiDir, 'steps.html'),
    cssPath: options.cssPath || path.join(uiDir, 'steps.css'),
    outPath: options.outPath || path.join(PROJECT_ROOT, 'dist', 'steps.html'),
    maxBytes: options.maxBytes ?? 65_536,
  });
}

export async function buildPromptsUi(options = {}) {
  const uiDir = options.uiDir || path.join(PROJECT_ROOT, 'src', 'ui');
  return buildUi({
    ...options,
    uiDir,
    entryPoint: options.entryPoint || path.join(uiDir, 'prompts-app.mjs'),
    htmlPath: options.htmlPath || path.join(uiDir, 'prompts.html'),
    cssPath: options.cssPath || path.join(uiDir, 'prompts.css'),
    outPath: options.outPath || path.join(PROJECT_ROOT, 'dist', 'prompts.html'),
    maxBytes: options.maxBytes ?? 65_536,
  });
}

export async function buildMonitorUi(options = {}) {
  const uiDir = options.uiDir || path.join(PROJECT_ROOT, 'src', 'ui');
  const res = await buildUi({
    ...options,
    uiDir,
    entryPoint: options.entryPoint || path.join(uiDir, 'monitor-app.mjs'),
    htmlPath: options.htmlPath || path.join(uiDir, 'monitor.html'),
    cssPath: options.cssPath || path.join(uiDir, 'monitor.css'),
    outPath: options.outPath || path.join(PROJECT_ROOT, 'dist', 'monitor.html'),
    maxBytes: options.maxBytes ?? 350_000,
    disableLegacyAlias: true,
  });
  // Extra offline CSP verification for standalone monitor bundle
  if (fs.existsSync(res.outPath)) {
    const html = fs.readFileSync(res.outPath, 'utf8');
    if (/<(?:script|link|img|iframe|object|embed)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(html)) {
      throw new Error('Standalone monitor.html contains external http(s) asset references');
    }
  }
  return res;
}

export async function buildProbeMonitorUi(options = {}) {
  const uiDir = options.uiDir || path.join(PROJECT_ROOT, 'src', 'ui');
  return buildUi({
    ...options,
    uiDir,
    entryPoint: options.entryPoint || path.join(uiDir, 'probe-monitor-app.mjs'),
    htmlPath: options.htmlPath || path.join(uiDir, 'probe-monitor.html'),
    cssPath: options.cssPath || path.join(uiDir, 'probe-monitor.css'),
    outPath: options.outPath || path.join(PROJECT_ROOT, 'dist', 'probe-monitor.html'),
    maxBytes: options.maxBytes ?? 65_536,
    disableLegacyAlias: true,
  });
}

export async function buildDashboardUi(options = {}) {
  const uiDir = options.uiDir || path.join(PROJECT_ROOT, 'src', 'ui');
  return buildUi({
    ...options,
    uiDir,
    extraCssPaths: options.extraCssPaths ?? [path.join(uiDir, 'monitor', 'monitor-addon.css')],
  });
}

export async function buildAllUi(options = {}) {
  const uiDir = options.uiDir || path.join(PROJECT_ROOT, 'src', 'ui');
  const outDir = options.outDir || path.join(PROJECT_ROOT, 'dist');
  const dashboard = await buildDashboardUi({ ...options, uiDir, outPath: path.join(outDir, 'dashboard.html') });
  const steps = await buildStepsUi({ ...options, uiDir, outPath: path.join(outDir, 'steps.html') });
  const prompts = await buildPromptsUi({ ...options, uiDir, outPath: path.join(outDir, 'prompts.html') });
  const monitor = fs.existsSync(path.join(uiDir, 'monitor.html'))
    ? await buildMonitorUi({ ...options, uiDir, outPath: path.join(outDir, 'monitor.html') })
    : null;
  const probe = fs.existsSync(path.join(uiDir, 'probe-monitor.html'))
    ? await buildProbeMonitorUi({ ...options, uiDir, outPath: path.join(outDir, 'probe-monitor.html') })
    : null;
  return { dashboard, steps, prompts, monitor, probe };
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const monitorOnly = process.argv.includes('--monitor-only');
  const probeOnly = process.argv.includes('--probe-only');
  if (probeOnly) {
    const probeRes = await buildProbeMonitorUi();
    console.log(
      `Built Gate A Probe UI: ${probeRes.outPath} (${(probeRes.byteSize / 1024).toFixed(1)} KiB; JS ${(probeRes.jsBytes / 1024).toFixed(1)} KiB, CSS ${(probeRes.cssBytes / 1024).toFixed(1)} KiB)`
    );
  } else if (monitorOnly) {
    const monRes = await buildMonitorUi();
    console.log(
      `Built standalone Monitor UI: ${monRes.outPath} (${(monRes.byteSize / 1024).toFixed(1)} KiB; JS ${(monRes.jsBytes / 1024).toFixed(1)} KiB, CSS ${(monRes.cssBytes / 1024).toFixed(1)} KiB)`
    );
  } else {
    const { dashboard: res, steps: stepsRes, prompts: promptsRes, monitor: monRes, probe: probeRes } = await buildAllUi();
    console.log(
      `Built single-file MCP App UI: ${res.outPath} (${(res.byteSize / 1024).toFixed(1)} KiB; JS ${(res.jsBytes / 1024).toFixed(1)} KiB, CSS ${(res.cssBytes / 1024).toFixed(1)} KiB)`
    );
    console.log(
      `Built standalone Steps UI: ${stepsRes.outPath} (${(stepsRes.byteSize / 1024).toFixed(1)} KiB; JS ${(stepsRes.jsBytes / 1024).toFixed(1)} KiB, CSS ${(stepsRes.cssBytes / 1024).toFixed(1)} KiB)`
    );
    console.log(
      `Built standalone Prompts UI: ${promptsRes.outPath} (${(promptsRes.byteSize / 1024).toFixed(1)} KiB; JS ${(promptsRes.jsBytes / 1024).toFixed(1)} KiB, CSS ${(promptsRes.cssBytes / 1024).toFixed(1)} KiB)`
    );
    if (monRes) {
      console.log(
        `Built standalone Monitor UI: ${monRes.outPath} (${(monRes.byteSize / 1024).toFixed(1)} KiB; JS ${(monRes.jsBytes / 1024).toFixed(1)} KiB, CSS ${(monRes.cssBytes / 1024).toFixed(1)} KiB)`
      );
    }
    if (probeRes) {
      console.log(
        `Built Gate A Probe UI: ${probeRes.outPath} (${(probeRes.byteSize / 1024).toFixed(1)} KiB; JS ${(probeRes.jsBytes / 1024).toFixed(1)} KiB, CSS ${(probeRes.cssBytes / 1024).toFixed(1)} KiB)`
      );
    }
  }
}
