const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

console.log('========================================');
console.log('  Packaging SteamAIReplyBot for Windows');
console.log('========================================\n');

const projectRoot = path.resolve(__dirname, '..');
const pkgJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));

// 1. Build dist with real tsc
console.log('[1/5] Building project dist...');
require('./build').runBuild();

// 2. Prepare release directory
const releaseDir = path.join(projectRoot, 'release');
fs.mkdirSync(releaseDir, { recursive: true });
const releaseDist = path.join(releaseDir, 'dist');
if (fs.existsSync(releaseDist)) {
  fs.rmSync(releaseDist, { recursive: true, force: true });
}
fs.mkdirSync(path.join(releaseDir, 'bin'), { recursive: true });
fs.mkdirSync(path.join(releaseDir, 'browsers'), { recursive: true });
fs.mkdirSync(path.join(releaseDir, 'prompts'), { recursive: true });
fs.mkdirSync(path.join(releaseDir, 'templates'), { recursive: true });
fs.mkdirSync(path.join(releaseDir, 'data', 'playwright-temp'), { recursive: true });
fs.mkdirSync(path.join(releaseDir, 'data', 'cookies'), { recursive: true });
fs.mkdirSync(path.join(releaseDir, 'data', 'logs'), { recursive: true });
fs.mkdirSync(path.join(releaseDir, 'data', 'config'), { recursive: true });

// 3. Always recompile native launcher to release/SteamAIReplyBot.exe (fail-fast if csc fails!)
console.log('[2/5] Compiling native Windows executable SteamAIReplyBot.exe ...');
const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const launcherSrc = path.join(projectRoot, 'src', 'launcher.cs');
const targetExe = path.join(releaseDir, 'SteamAIReplyBot.exe');

if (fs.existsSync(cscPath)) {
  const iconPath = path.join(projectRoot, 'src', 'app.ico');
  const manifestPath = path.join(projectRoot, 'src', 'app.manifest');
  const cscArgs = ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/debug-'];
  if (fs.existsSync(iconPath)) cscArgs.push(`/win32icon:${iconPath}`);
  if (fs.existsSync(manifestPath)) cscArgs.push(`/win32manifest:${manifestPath}`);
  cscArgs.push(`/out:${targetExe}`);
  cscArgs.push(launcherSrc);

  execFileSync(cscPath, cscArgs, { stdio: 'inherit' });
  console.log('  -> release/SteamAIReplyBot.exe compiled cleanly!');
} else if (!fs.existsSync(targetExe)) {
  throw new Error(`csc.exe not found at ${cscPath} and ${targetExe} does not exist.`);
} else {
  console.warn('  -> csc.exe not found; keeping existing SteamAIReplyBot.exe');
}

// 4. Copy Node runtime & runtime entry scripts (fail-fast; never fall back to private caches)
console.log('[3/5] Bundling Node.js runtime into release/bin/ ...');
const systemNodeExe = process.execPath;
const targetNodeExe = path.join(releaseDir, 'bin', 'node.exe');
if (!systemNodeExe || !fs.existsSync(systemNodeExe)) {
  throw new Error(`Unable to locate current node.exe runtime at ${systemNodeExe}`);
}
let needsNodeCopy = !fs.existsSync(targetNodeExe);
if (!needsNodeCopy) {
  const srcStat = fs.statSync(systemNodeExe);
  const dstStat = fs.statSync(targetNodeExe);
  if (srcStat.size !== dstStat.size) needsNodeCopy = true;
}
if (needsNodeCopy) {
  fs.copyFileSync(systemNodeExe, targetNodeExe);
}

copyFolderRecursiveSync(path.join(projectRoot, 'dist'), path.join(releaseDir, 'dist'));
for (const fileName of ['patch-fs.js', 'bootstrap.js', 'start-background.vbs', 'package.json']) {
  const src = path.join(projectRoot, fileName);
  if (!fs.existsSync(src)) {
    throw new Error(`Required runtime file missing: ${src}`);
  }
  fs.copyFileSync(src, path.join(releaseDir, fileName));
}

// 5. Copy prompts and templates STRICTLY from repo source templates/ (NEVER from live data/!)
console.log('[4/5] Copying prompts/ and templates/ from clean repo sources...');
copyFolderRecursiveSync(path.join(projectRoot, 'prompts'), path.join(releaseDir, 'prompts'));
copyFolderRecursiveSync(path.join(projectRoot, 'templates'), path.join(releaseDir, 'templates'));

// 6. Copy ALL production node_modules dependencies (excluding devDependencies like typescript/@types)
console.log('[5/5] Packaging production node_modules into release/node_modules/ ...');
const localNodeModules = path.join(projectRoot, 'node_modules');
const targetNodeModules = path.join(releaseDir, 'node_modules');
if (fs.existsSync(targetNodeModules)) {
  fs.rmSync(targetNodeModules, { recursive: true, force: true });
}
fs.mkdirSync(targetNodeModules, { recursive: true });

const devOnlyTopLevel = new Set(Object.keys(pkgJson.devDependencies || {}));
const prodDeps = new Set(Object.keys(pkgJson.dependencies || {}));
// Remove devOnly packages that are not also in dependencies
for (const d of prodDeps) devOnlyTopLevel.delete(d);

for (const entry of fs.readdirSync(localNodeModules, { withFileTypes: true })) {
  if (entry.name === '.bin' || entry.name === '.package-lock.json') continue;
  if (entry.name === '@types') continue;
  if (devOnlyTopLevel.has(entry.name)) continue;

  const srcPath = path.join(localNodeModules, entry.name);
  const dstPath = path.join(targetNodeModules, entry.name);
  if (entry.isDirectory()) {
    copyFolderRecursiveSync(srcPath, dstPath);
  } else {
    fs.copyFileSync(srcPath, dstPath);
  }
}

// Write safe example configs
const configExample = {
  STEAM_PROFILE_URL: 'https://steamcommunity.com/id/YOUR_STEAM_ID/',
  DEEPSEEK_API_KEY: 'YOUR_DEEPSEEK_API_KEY',
  DEEPSEEK_MODEL: 'deepseek-chat',
  DEEPSEEK_BASE_URL: 'https://api.deepseek.com/v1',
  TRANSPORT_MODE: 'auto',
  CHECK_INTERVAL_MIN_SECONDS: 90,
  CHECK_INTERVAL_MAX_SECONDS: 180,
  DRY_RUN: true,
  MAX_REPLIES_PER_HOUR: 10,
  MAX_REPLIES_PER_DAY: 50,
  MAX_HOLIDAY_MESSAGES_PER_DAY: 5,
  HOLIDAY_ACTIVE_DAYS: 30,
  HOLIDAY_SEND_START: '09:00',
  HOLIDAY_SEND_END: '22:00',
  DEFAULT_LANGUAGE: 'zh',
  TIMEZONE: 'Asia/Shanghai',
  MIN_REPLY_DELAY_SECONDS: 60,
  MAX_REPLY_DELAY_SECONDS: 240,
  AI_REQUEST_DELAY_MS: 2000,
  MEMORY_WARNING_MB: 450,
  MEMORY_CRITICAL_MB: 700,
  PROXY_SERVER: '',
  PROXY_BYPASS: '127.0.0.1,localhost,*.deepseek.com',
  STEAM_TIMEOUT_MS: 35000,
  BOT_ENABLED: false,
  EMERGENCY_STOP: false
};
fs.writeFileSync(path.join(releaseDir, 'config.json.example'), JSON.stringify(configExample, null, 2), 'utf8');

const envExample = `# Steam AI Reply Bot V${pkgJson.version} Environment Configuration
STEAM_PROFILE_URL=https://steamcommunity.com/id/YOUR_STEAM_ID/
DEEPSEEK_API_KEY=YOUR_DEEPSEEK_API_KEY
DEEPSEEK_MODEL=deepseek-chat
TRANSPORT_MODE=auto
TIMEZONE=Asia/Shanghai
DRY_RUN=true
CHECK_INTERVAL_MIN_SECONDS=90
CHECK_INTERVAL_MAX_SECONDS=180
MAX_REPLIES_PER_HOUR=10
MAX_REPLIES_PER_DAY=50
MEMORY_WARNING_MB=450
MEMORY_CRITICAL_MB=700
PROXY_SERVER=
PROXY_BYPASS=127.0.0.1,localhost,*.deepseek.com
STEAM_TIMEOUT_MS=35000
BOT_ENABLED=false
EMERGENCY_STOP=false
`;
fs.writeFileSync(path.join(releaseDir, '.env.example'), envExample, 'utf8');

const browsersReadme = `【SteamAIReplyBot V${pkgJson.version} 运行引擎说明】
1. 推荐使用 Web UI -> 「登录会话」中的「手机令牌扫码登录」：
   扫码后自动切换为纯 HTTP 轻引擎（零常驻 Chromium，约 200 天自动续期）。
2. 如需使用传统浏览器模式，本程序按以下顺序自动检测 Chromium：
   - 本目录 release/browsers/ 内部的便携版 Chromium
   - 系统已安装的 Google Chrome 或 Microsoft Edge
`;
fs.writeFileSync(path.join(releaseDir, 'browsers', 'README.txt'), browsersReadme, 'utf8');

console.log(`\n✅ Packaging V${pkgJson.version} completed successfully!`);
console.log(`Executable located at: ${targetExe}`);

function copyFolderRecursiveSync(src, dest) {
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.name === 'bot-instance.lock' ||
      entry.name.endsWith('.lock') ||
      entry.name === 'playwright-temp' ||
      entry.name.endsWith('-wal') ||
      entry.name.endsWith('-shm') ||
      entry.name.endsWith('-journal') ||
      entry.name.startsWith('bot.db') ||
      entry.name.startsWith('steam-reply.db') ||
      entry.name === 'steam-session.enc.json' ||
      entry.name === '.session.key'
    ) {
      continue;
    }
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.name === 'browser-profile' && fs.existsSync(destPath)) {
      continue;
    }
    if (entry.isDirectory()) {
      copyFolderRecursiveSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}
