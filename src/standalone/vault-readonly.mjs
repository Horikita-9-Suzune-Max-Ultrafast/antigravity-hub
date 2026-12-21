import fs from 'node:fs';
import path from 'node:path';
import { getDataPaths } from '../core/paths.mjs';
import { sanitizeDisplayTitle, redactSensitiveText } from '../core/redact.mjs';

/**
 * Strictly read-only browser/search over existing Vault Markdown memories:
 * `<dataDir>/projects/<slug>/memories/*.md`.
 * Never opens legacy `index.sqlite`, never writes any file, never returns `rawMarkdown`,
 * and redacts all host local paths / secrets before returning.
 */
export function queryVaultReadonly(args = {}, options = {}) {
  const { projectsDir } = getDataPaths(options);
  if (!fs.existsSync(projectsDir)) {
    return { ok: true, readonly: true, items: [], total: 0, note: '未检测到历史记忆目录。' };
  }

  const query = String(args.query || '').trim().toLowerCase();
  const projectFilter = String(args.project || '').trim().toLowerCase();
  const kindFilter = String(args.kind || '').trim().toLowerCase();
  const limit = Math.max(1, Math.min(100, Math.round(Number(args.limit) || 30)));
  const items = [];

  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return { ok: true, readonly: true, items: [], total: 0, note: '无法读取历史记忆目录。' };
  }

  for (const dir of projectDirs) {
    if (projectFilter && !dir.name.toLowerCase().includes(projectFilter)) continue;
    const memDir = path.join(projectsDir, dir.name, 'memories');
    if (!fs.existsSync(memDir)) continue;
    let files = [];
    try {
      files = fs.readdirSync(memDir).filter((f) => f.endsWith('.md'));
    } catch {
      continue;
    }
    for (const file of files) {
      const fullPath = path.join(memDir, file);
      let stat;
      let text;
      try {
        stat = fs.statSync(fullPath);
        if (!stat.isFile() || stat.size > 512 * 1024) continue;
        text = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }

      // Extract lightweight frontmatter fields if present
      let rawTitle = file.replace(/\.md$/i, '');
      let kind = 'memory';
      let body = text;
      if (text.startsWith('---')) {
        const end = text.indexOf('\n---', 3);
        if (end !== -1) {
          const fm = text.slice(3, end);
          const km = fm.match(/^kind:\s*(.+)$/m);
          const tm = fm.match(/^title:\s*(.+)$/m);
          if (km) kind = km[1].trim().replace(/^['"]|['"]$/g, '');
          if (tm) rawTitle = tm[1].trim().replace(/^['"]|['"]$/g, '');
          body = text.slice(end + 4).trim();
        }
      }

      if (kindFilter && kind.toLowerCase() !== kindFilter) continue;

      if (query) {
        const hay = `${rawTitle}\n${kind}\n${dir.name}\n${body}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }

      const safeTitle = sanitizeDisplayTitle(rawTitle, 100) || '记忆条目';
      const safeSnippet = redactSensitiveText(body.replace(/\s+/g, ' ').trim()).slice(0, 260);
      items.push({
        id: `${dir.name}/${file.replace(/\.md$/i, '')}`,
        project: dir.name,
        kind,
        title: safeTitle,
        snippet: safeSnippet,
        updatedAtMs: Math.round(stat.mtimeMs),
      });
    }
  }

  items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return {
    ok: true,
    readonly: true,
    total: items.length,
    items: items.slice(0, limit),
  };
}
