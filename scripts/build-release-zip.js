const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const pkgJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
const version = process.env.VERSION || process.argv[2] || `v${pkgJson.version}`;
const packageName = `SteamAIReplyBot-${version}-windows-x64`;

console.log('====================================================');
console.log('  Building Clean Portable Release Package (ZIP)    ');
console.log(`  Target: ${packageName}.zip    `);
console.log('====================================================\n');

const artifactsDir = path.join(projectRoot, 'artifacts');
const stagingDir = path.join(artifactsDir, packageName);
const targetZip = path.join(artifactsDir, `${packageName}.zip`);

fs.mkdirSync(artifactsDir, { recursive: true });
if (fs.existsSync(stagingDir)) {
  console.log('[1/6] Cleaning existing staging directory...');
  fs.rmSync(stagingDir, { recursive: true, force: true });
}
fs.mkdirSync(stagingDir, { recursive: true });

function copyDirSync(src, dest, filterFn = () => true) {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (!filterFn(srcPath, entry.name, entry.isDirectory())) {
      continue;
    }
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath, filterFn);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// 2. Run deterministic package.js so dist/, SteamAIReplyBot.exe, and production node_modules are always 100% fresh!
console.log('[2/6] Building fresh release/ artifacts via scripts/package.js ...');
require('./package');

const launcherExe = path.join(projectRoot, 'release', 'SteamAIReplyBot.exe');
if (!fs.existsSync(launcherExe)) {
  throw new Error(`Missing compiled launcher executable: ${launcherExe}`);
}

// 3. Staging required runtime files
console.log('[3/6] Staging runtime files into clean release bundle...');
fs.copyFileSync(launcherExe, path.join(stagingDir, 'SteamAIReplyBot.exe'));
fs.copyFileSync(path.join(projectRoot, 'bootstrap.js'), path.join(stagingDir, 'bootstrap.js'));
fs.copyFileSync(path.join(projectRoot, 'patch-fs.js'), path.join(stagingDir, 'patch-fs.js'));
fs.copyFileSync(path.join(projectRoot, 'start-background.vbs'), path.join(stagingDir, 'start-background.vbs'));
fs.copyFileSync(path.join(projectRoot, 'package.json'), path.join(stagingDir, 'package.json'));

copyDirSync(path.join(projectRoot, 'release', 'bin'), path.join(stagingDir, 'bin'));
copyDirSync(path.join(projectRoot, 'dist'), path.join(stagingDir, 'dist'));
copyDirSync(path.join(projectRoot, 'release', 'node_modules'), path.join(stagingDir, 'node_modules'));
copyDirSync(path.join(projectRoot, 'prompts'), path.join(stagingDir, 'prompts'));
copyDirSync(path.join(projectRoot, 'templates'), path.join(stagingDir, 'templates'));

// Copy safe docs & example configs from repo root first, falling back to release/ or github-release/
function copyFirstExisting(candidates, destName) {
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      fs.copyFileSync(cand, path.join(stagingDir, destName));
      return;
    }
  }
  throw new Error(`Required release file not found for ${destName}`);
}

copyFirstExisting(
  [path.join(projectRoot, 'config.example.json'), path.join(projectRoot, 'release', 'config.json.example'), path.join(projectRoot, 'github-release', 'config.example.json')],
  'config.example.json'
);
copyFirstExisting(
  [path.join(projectRoot, 'runtime-control.example.json'), path.join(projectRoot, 'github-release', 'runtime-control.example.json')],
  'runtime-control.example.json'
);
copyFirstExisting(
  [path.join(projectRoot, '.env.example'), path.join(projectRoot, 'release', '.env.example'), path.join(projectRoot, 'github-release', '.env.example')],
  '.env.example'
);
copyFirstExisting(
  [path.join(projectRoot, 'README.md'), path.join(projectRoot, 'github-release', 'README.md')],
  'README.md'
);
copyFirstExisting(
  [path.join(projectRoot, 'LICENSE'), path.join(projectRoot, 'github-release', 'LICENSE')],
  'LICENSE'
);

const assetsSrc = fs.existsSync(path.join(projectRoot, 'assets'))
  ? path.join(projectRoot, 'assets')
  : path.join(projectRoot, 'github-release', 'assets');
if (fs.existsSync(assetsSrc)) {
  copyDirSync(assetsSrc, path.join(stagingDir, 'assets'));
}

// 4. Verification before compression (Check for forbidden runtime/secret files)
console.log('[4/6] Verifying zero private data before compression...');
const forbiddenPatterns = [
  /\.sqlite$/i,
  /\.sqlite3$/i,
  /\.db$/i,
  /\.db-wal$/i,
  /\.db-shm$/i,
  /\.log$/i,
  /^config\.json$/i,
  /^\.env$/i,
  /^\.env\.local$/i,
  /^runtime-control\.json$/i,
  /^steam-session\.enc\.json$/i,
  /^\.session\.key$/i,
  /^RELEASE_AUDIT\.md$/i
];

function checkDir(dir, isInsideNodeModules = false) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const inNm = isInsideNodeModules || (dir === stagingDir && entry.name === 'node_modules');
    if (!inNm) {
      if (entry.name === 'data' && entry.isDirectory()) {
        throw new Error(`Forbidden directory found in staging: ${fullPath}`);
      }
      if (entry.name === 'cookies' || entry.name === 'browser-profile' || entry.name === 'logs') {
        throw new Error(`Forbidden runtime folder found in staging: ${fullPath}`);
      }
      for (const pat of forbiddenPatterns) {
        if (pat.test(entry.name)) {
          throw new Error(`Forbidden file found in staging: ${fullPath}`);
        }
      }
    }
    if (entry.isDirectory()) {
      checkDir(fullPath, inNm);
    }
  }
}
checkDir(stagingDir);
console.log('  -> Pre-compression audit passed: 100% clean!');

// 5. Compress to ZIP safely via execFileSync + PowerShell env args (zero shell injection)
console.log('[5/6] Creating ZIP archive with maximum compression...');
if (fs.existsSync(targetZip)) {
  fs.unlinkSync(targetZip);
}

execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "$ProgressPreference = 'SilentlyContinue'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:STAGING_DIR, $env:TARGET_ZIP, [System.IO.Compression.CompressionLevel]::Optimal, $false)"
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      STAGING_DIR: stagingDir,
      TARGET_ZIP: targetZip
    }
  }
);

// 6. Inspect final ZIP archive
console.log('\n[6/6] Inspecting generated release archive...');
const zipStats = fs.statSync(targetZip);
const zipSizeMb = (zipStats.size / (1024 * 1024)).toFixed(2);
console.log(`  -> ZIP Path: ${targetZip}`);
console.log(`  -> ZIP Size: ${zipSizeMb} MB (${zipStats.size} bytes)\n`);

let stagedCount = 0;
function countFiles(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) countFiles(p);
    else stagedCount++;
  }
}
countFiles(stagingDir);
console.log(`  -> Staged File Count: ${stagedCount} files`);
console.log('====================================================');
console.log('  Release Package Built Successfully!');
console.log('====================================================\n');
