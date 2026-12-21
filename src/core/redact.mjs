const SECRET_PATTERNS = [
  // PEM private keys
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '[REDACTED_PRIVATE_KEY]',
  },
  // Authorization Bearer tokens
  {
    re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
    replace: '$1[REDACTED_TOKEN]',
  },
  // JWT tokens (3 dot-separated base64url segments starting with eyJ)
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: '[REDACTED_JWT]',
  },
  // OpenAI / Anthropic / Google / GitHub / GitLab / Slack / AWS keys
  {
    re: /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g,
    replace: '[REDACTED_API_KEY]',
  },
  {
    re: /\b(AIza[0-9A-Za-z_-]{28,})\b/g,
    replace: '[REDACTED_GOOGLE_KEY]',
  },
  {
    re: /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: '[REDACTED_GITHUB_TOKEN]',
  },
  {
    re: /\b(glpat-[A-Za-z0-9_-]{16,})\b/g,
    replace: '[REDACTED_GITLAB_TOKEN]',
  },
  {
    re: /\b(xox[baprs]-[A-Za-z0-9-]{14,})\b/g,
    replace: '[REDACTED_SLACK_TOKEN]',
  },
  {
    re: /\b(AKIA[0-9A-Z]{16})\b/g,
    replace: '[REDACTED_AWS_KEY]',
  },
  // URL basic auth credentials: https://user:pass@host
  {
    re: /(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    replace: '$1[REDACTED_SECRET]$3',
  },
  // Generic key=value / "api_key": "..." assignments
  {
    re: /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd|csrf[_-]?token)\s*[:=]\s*["']?)([A-Za-z0-9._~+/=-]{8,})(["']?)/gi,
    replace: '$1[REDACTED]$3',
  },
  // CLI secret flags: --token <val>, --password <val>, --api-key <val>, --secret <val>, -p <val>
  {
    re: /(--(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|token|password|passwd|csrf[_-]?token)(?:\s+|=))(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi,
    replace: '$1[REDACTED]',
  },
];

// Generic host-path & URI patterns for zero-leakage monitor summaries/exports (NO test-specific literals)
const KNOWN_POSIX_ROOTS =
  'Users|home|root|var|tmp|etc|opt|mnt|Volumes|srv|data|app|apps|workspace|workspaces|proc|sys|usr|lib|lib64|bin|sbin|run|dev|private|media|nfs|backup|backups|secrets|keys|config|storage|share|tenant|tenants|local';

const QUOTED_PATH_CORE =
  `(?:file:\\/\\/\\/|[A-Za-z]:[\\\\/]|\\\\\\\\[A-Za-z0-9._-]+\\\\[A-Za-z0-9._$-]+|\\/\\/[A-Za-z0-9._-]+\\/[A-Za-z0-9._$-]+|%[A-Za-z_][A-Za-z0-9_]*%\\\\|\\$\\{?[A-Za-z_][A-Za-z0-9_]*\\}?\\/|~\\/|\\/(?:${KNOWN_POSIX_ROOTS})\\/|\\/[A-Za-z0-9._\\u4e00-\\u9fff-]+\\/[^\\r\\n]+\\/)`;

const PATH_AND_CMD_PATTERNS = [
  // Quoted paths first (double / single / backtick) — preserves surrounding quotes and handles spaces, Unicode, and punctuation inside paths
  {
    re: new RegExp(`"(${QUOTED_PATH_CORE}[^"\\r\\n]*)"`, 'gi'),
    replace: '"[REDACTED_PATH]"',
  },
  {
    re: new RegExp(`'(${QUOTED_PATH_CORE}[^'\\r\\n]*)'`, 'gi'),
    replace: "'[REDACTED_PATH]'",
  },
  {
    re: new RegExp(`\`(${QUOTED_PATH_CORE}[^\`\\r\\n]*)\``, 'gi'),
    replace: '`[REDACTED_PATH]`',
  },
  // Quoted generic multi-segment POSIX paths (e.g. "/custom-root/QA Team/Case 1/notes.txt")
  {
    re: /"(\/[A-Za-z0-9._\u4e00-\u9fff-]+\/[^"\r\n]+)"/g,
    replace: '"[REDACTED_PATH]"',
  },
  {
    re: /'(\/[A-Za-z0-9._\u4e00-\u9fff-]+\/[^'\r\n]+)'/g,
    replace: "'[REDACTED_PATH]'",
  },
  {
    re: /`(\/[A-Za-z0-9._\u4e00-\u9fff-]+\/[^`\r\n]+)`/g,
    replace: '`[REDACTED_PATH]`',
  },
  // file:/// URIs (linear-time, allows spaces/Unicode until delimiter)
  {
    re: /file:\/\/\/[^"'`,;)\]\r\n<>|\u3001\u3002\uff0c\uff1b\uff09]+/gi,
    replace: '[REDACTED_PATH]',
  },
  // Windows drive-letter paths (backslash or forward slash, including spaces, consecutive spaces, Chinese, and single-level files)
  {
    re: /\b[A-Za-z]:\\[^:*?"<>|\r\n"'`,;)\]\u3001\u3002\uff0c\uff1b\uff09]+/g,
    replace: '[REDACTED_PATH]',
  },
  {
    re: /\b[A-Za-z]:\/[^:*?"<>|\r\n"'`,;)\]\u3001\u3002\uff0c\uff1b\uff09]+/g,
    replace: '[REDACTED_PATH]',
  },
  // UNC paths \\server\share\... and //server/share/... (excluding protocol ://)
  {
    re: /\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._$-]+(?:\\[^:*?"<>|\r\n"'`,;)\]\u3001\u3002\uff0c\uff1b\uff09]+)?/g,
    replace: '[REDACTED_PATH]',
  },
  {
    re: /(?<![A-Za-z]:)\/\/[A-Za-z0-9._-]+\/[A-Za-z0-9._$-]+(?:\/[^:*?"<>|\r\n"'`,;)\]\u3001\u3002\uff0c\uff1b\uff09]+)?/g,
    replace: '[REDACTED_PATH]',
  },
  // Env-var and home-dir paths (%USERPROFILE%\..., $HOME/..., ${HOME}/..., ~/...)
  {
    re: /%[A-Za-z_][A-Za-z0-9_]*%\\[^:*?"<>|\r\n"'`,;)\]\u3001\u3002\uff0c\uff1b\uff09]+/g,
    replace: '[REDACTED_PATH]',
  },
  {
    re: /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?\/[^:*?"<>|\r\n"'`,;)\]\u3001\u3002\uff0c\uff1b\uff09]+/g,
    replace: '[REDACTED_PATH]',
  },
  {
    re: /(?:^|[\s"'(=:,;\[\u4e00-\u9fff])(~\/[^:*?"<>|\r\n"'`,;)\]\u3001\u3002\uff0c\uff1b\uff09]+)/g,
    replace: (match, p1) => match.slice(0, match.length - p1.length) + '[REDACTED_PATH]',
  },
  // POSIX absolute paths under known system/data/tenant roots (conservatively includes spaces/Unicode to delimiter)
  {
    re: new RegExp(
      `(?:^|[\\s"'(=:,;\\[\\u4e00-\\u9fff])(\\/(?:${KNOWN_POSIX_ROOTS})\\/[^:*?"<>|\\r\\n"'\`,;)\\]\\u3001\\u3002\\uff0c\\uff1b\\uff09]+)`,
      'g'
    ),
    replace: (match, p1) => match.slice(0, match.length - p1.length) + '[REDACTED_PATH]',
  },
  // Generic multi-segment POSIX absolute paths (allows spaces inside directory segments followed by `/`, keeps trailing natural-language prose intact)
  {
    re: /(?:^|[\s"'(=:,;\[\u4e00-\u9fff])(\/(?:[A-Za-z0-9._\u4e00-\u9fff-][A-Za-z0-9._\u4e00-\u9fff -]*\/)+[^\s"'`,;)\]\r\n<>|\u3001\u3002\uff0c\uff1b\uff09]+)/g,
    replace: (match, p1) => match.slice(0, match.length - p1.length) + '[REDACTED_PATH]',
  },
];

// Sensitive inline shell interpreter invocations (e.g. "pwsh -Command ...", "node -e ...", "bash -c ...")
const INLINE_INTERPRETER_RE =
  /\b(pwsh|powershell|cmd|bash|sh|zsh|fish|node|python3?|perl|ruby|php)(?:\.exe)?\s+(-c|-e|--eval|-Command|-EncodedCommand|-File|\/c|\/k)\s+[^\r\n;&|]+/gi;

// Unambiguous CLI / shell command verbs followed by arguments (stops at command separator)
const INLINE_VERB_CMD_RE =
  /(?:^|[\s;&|"'(\[])((?:echo|printf|export|setx|eval|chmod|chown|rmdir|xcopy|robocopy|grep|rg|curl|wget|nc|netcat|ssh|scp|rsync|certutil|base64|Invoke-Expression|iex|Invoke-WebRequest|iwr|Write-Output|Write-Host|Out-File|Set-Content|Add-Content|Get-Content|Select-String)(?:\.exe)?\s+[^\r\n;&|]+)/gi;

// Ambiguous shell verbs redacted ONLY when accompanied by shell flags, paths, quotes, or variables
const AMBIGUOUS_CMD_WITH_ARGS_RE =
  /\b(cat|type|head|tail|sed|awk|tee|cp|mv|rm|del|find|docker|kubectl|git|node|python3?|sh)(?:\.exe)?\s+(?=[^\r\n;&|]*(?:--?[A-Za-z]|\/[A-Za-z0-9]|\[REDACTED_PATH\]|["'`$%]|\\))[^\r\n;&|]+/gi;

/**
 * Redact sensitive credentials from plain text.
 */
export function redactText(input) {
  if (input == null) return '';
  let out = String(input);
  for (const { re, replace } of SECRET_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}

/**
 * Stronger privacy redaction for monitor titles, step labels, error summaries, and diagnostic exports.
 * Strips secrets, Windows/UNC/POSIX absolute paths, file:// URIs, sensitive filenames, and inline command arguments.
 */
export function redactSensitiveText(input) {
  if (input == null) return '';
  let out = redactText(String(input));
  out = out.replace(INLINE_INTERPRETER_RE, '$1 [REDACTED_CMD]');
  out = out.replace(INLINE_VERB_CMD_RE, (match, cmd) => match.slice(0, match.length - cmd.length) + '[REDACTED_CMD]');
  for (const { re, replace } of PATH_AND_CMD_PATTERNS) {
    out = out.replace(re, replace);
  }
  out = out.replace(AMBIGUOUS_CMD_WITH_ARGS_RE, '[REDACTED_CMD]');
  // Collapse adjacent duplicate [REDACTED_CMD] tokens
  out = out.replace(/(?:\[REDACTED_CMD\]\s*){2,}/g, '[REDACTED_CMD] ');
  // Redact direct sensitive env/key filenames and dotfiles (.env, .env.local, id_rsa, etc.)
  out = out.replace(/(?:^|[\s"'(=:,;\[])(\.env(?:\.[A-Za-z0-9._-]+)?)\b/gi, (match, f) => match.slice(0, match.length - f.length) + '[REDACTED_FILE]');
  out = out.replace(/\b[A-Za-z0-9._-]+\.(?:env|pem|key|p12|pfx|keystore|jks|kdbx|ppk)\b/gi, '[REDACTED_FILE]');
  return out.trimEnd();
}

/**
 * Collapse whitespace, apply full privacy redaction, and bound length for display titles / focus text.
 */
export function sanitizeDisplayTitle(text, maxLen = 80) {
  if (text == null) return '';
  const cleaned = redactSensitiveText(String(text)).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

/**
 * Sanitize a git branch name for safe display (strips paths, tokens, and control chars).
 */
export function sanitizeBranchName(branch, maxLen = 64) {
  if (branch == null) return null;
  const cleaned = redactSensitiveText(String(branch)).replace(/[\r\n\t\0]+/g, '').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

const SENSITIVE_KEY_RE = /(token|secret|password|passwd|api[_-]?key|authorization|cookie|private[_-]?key|credential|csrf)/i;

/**
 * Recursively redact sensitive values in arbitrary JSON-compatible structures.
 */
export function redactObject(value, depth = 0, { strictPaths = false } = {}) {
  if (depth > 8) return '[TRUNCATED_DEPTH]';
  if (value == null) return value;
  if (typeof value === 'string') return strictPaths ? redactSensitiveText(value) : redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactObject(item, depth + 1, { strictPaths }));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactObject(v, depth + 1, { strictPaths });
      }
    }
    return out;
  }
  return String(value);
}
