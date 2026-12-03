const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const pkgJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
const version = process.env.VERSION || process.argv[2] || `v${pkgJson.version}`;
const zipPath = path.resolve(projectRoot, 'artifacts', `SteamAIReplyBot-${version}-windows-x64.zip`);

if (!fs.existsSync(zipPath)) {
  console.error(`❌ Release ZIP not found: ${zipPath}`);
  process.exit(1);
}

console.log('Verifying ZIP:', zipPath);

const output = execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::OpenRead($env:ZIP_PATH); try { $z.Entries.FullName } finally { $z.Dispose() }"
  ],
  {
    maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, ZIP_PATH: zipPath }
  }
).toString();

const entries = output.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
console.log(`Total entries in zip: ${entries.length}`);

const forbidden = [
  'database.sqlite',
  'cookies',
  'browser-profile',
  'config.json',
  'runtime-control.json',
  'steam-session.enc.json',
  '.session.key',
  'logs'
];

const violations = [];
for (const entry of entries) {
  const lower = entry.toLowerCase().replace(/\\/g, '/');
  if (lower.startsWith('node_modules/')) continue;
  const baseName = path.basename(lower);
  for (const f of forbidden) {
    if ((baseName === f || lower.includes(`/${f}/`)) && !lower.includes('.example')) {
      violations.push({ entry, rule: f });
    }
  }
}

if (violations.length === 0) {
  console.log('✅ AUDIT PASSED: 0 forbidden files/folders found in zip.');
} else {
  console.error('❌ AUDIT FAILED: Forbidden items found:', violations);
  process.exit(1);
}

const stats = fs.statSync(zipPath);
console.log(`File: ${zipPath}`);
console.log(`Size: ${(stats.size / (1024 * 1024)).toFixed(2)} MB (${stats.size} bytes)`);
console.log(`Mtime (Modified): ${stats.mtime.toISOString()}`);
