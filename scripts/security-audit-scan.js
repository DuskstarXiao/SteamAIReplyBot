const fs = require('fs');
const path = require('path');

const targetDir = path.resolve(__dirname, '..', process.argv[2] || 'github-release');

console.log('====================================================');
console.log('       RELEASE SECURITY & PRIVACY AUDIT SCANNER     ');
console.log('====================================================\n');
console.log(`Auditing target: ${targetDir}\n`);

if (!fs.existsSync(targetDir)) {
  console.error(`ERROR: Target directory does not exist: ${targetDir}`);
  process.exit(1);
}

// Generic secret & private-artifact detection rules (never hardcode personal PII in repo!)
const SENSITIVE_RULES = [
  { name: 'Generic Live OpenAI/DeepSeek API Key', pattern: /\bsk-[a-zA-Z0-9_-]{24,}\b/g },
  { name: 'Real Steam Login Secure Token', pattern: /steamLoginSecure=[a-zA-Z0-9%_-]{20,}/gi },
  { name: 'Real Steam Refresh Token JWT', pattern: /steamRefresh_steam=[a-zA-Z0-9%._-]{20,}/gi },
  { name: 'Clash Subscription Token URL', pattern: /https?:\/\/[^\s"'`]+(?:subscribe|sub)[^\s"'`]*token=[a-zA-Z0-9_-]{8,}/gi },
  { name: 'Private Bearer Authorization Header', pattern: /Authorization["']?\s*[:=]\s*["']?Bearer\s+[a-zA-Z0-9._-]{20,}/gi },
  { name: 'Live Database File extension', fileCheck: (filename) => /\.(sqlite|sqlite3|db|db-wal|db-shm)$/i.test(filename) },
  { name: 'Live Log File extension', fileCheck: (filename) => /\.log$/i.test(filename) },
  {
    name: 'Private Config or Session file',
    fileCheck: (filename) =>
      filename === 'config.json' ||
      filename === 'runtime-control.json' ||
      filename === '.env' ||
      filename === 'steam-session.enc.json' ||
      filename === 'steam-cookies.enc.json'
  }
];

// Optional local-only extra patterns via env var AUDIT_EXTRA_PATTERNS (comma-separated)
const extraPatterns = (process.env.AUDIT_EXTRA_PATTERNS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
for (const token of extraPatterns) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  SENSITIVE_RULES.push({
    name: 'Custom Audit Pattern',
    pattern: new RegExp(escaped, 'gi')
  });
}

let totalFilesScanned = 0;
let totalIssuesFound = 0;
const issues = [];

function scanFile(filePath) {
  const relPath = path.relative(targetDir, filePath);
  const baseName = path.basename(filePath);
  totalFilesScanned++;

  for (const rule of SENSITIVE_RULES) {
    if (rule.fileCheck && rule.fileCheck(baseName)) {
      totalIssuesFound++;
      issues.push({
        file: relPath,
        rule: rule.name,
        line: 0,
        snippet: `Forbidden file name found: ${baseName}`
      });
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  if (['.ico', '.png', '.jpg', '.jpeg', '.gif', '.exe', '.dll', '.bin', '.zip'].includes(ext)) {
    return;
  }

  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return;
  }

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of SENSITIVE_RULES) {
      if (rule.pattern) {
        rule.pattern.lastIndex = 0;
        if (rule.pattern.test(line)) {
          totalIssuesFound++;
          issues.push({
            file: relPath,
            rule: rule.name,
            line: i + 1,
            snippet: line.trim().slice(0, 120)
          });
        }
      }
    }
  }
}

function walkDir(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    if (entry.isDirectory()) {
      walkDir(full);
    } else {
      scanFile(full);
    }
  }
}

walkDir(targetDir);

console.log(`Scanned ${totalFilesScanned} files. Issues found: ${totalIssuesFound}`);
if (totalIssuesFound > 0) {
  for (const issue of issues) {
    console.error(`  [FAIL] ${issue.file}:${issue.line} (${issue.rule}) -> ${issue.snippet}`);
  }
  process.exit(1);
}
console.log('✅ Security & privacy audit passed with 0 issues.');
