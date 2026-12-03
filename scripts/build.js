const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const projectRoot = path.resolve(__dirname, '..');
const srcDir = path.join(projectRoot, 'src');
const distDir = path.join(projectRoot, 'dist');
const releaseDir = path.join(projectRoot, 'release');
const releaseDist = path.join(releaseDir, 'dist');

function copyDirStrict(fromDir, toDir, filterFn = () => true) {
  fs.mkdirSync(toDir, { recursive: true });
  const entries = fs.readdirSync(fromDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(fromDir, entry.name);
    const dstPath = path.join(toDir, entry.name);
    if (!filterFn(srcPath, entry.name, entry.isDirectory())) {
      continue;
    }
    if (entry.isDirectory()) {
      copyDirStrict(srcPath, dstPath, filterFn);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function resolveTscScript() {
  const localTsc = path.join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc');
  if (fs.existsSync(localTsc)) {
    return localTsc;
  }
  throw new Error('TypeScript compiler (node_modules/typescript/bin/tsc) not found. Please run `npm install`.');
}

function runBuild(options = {}) {
  const syncRelease = options.syncRelease !== false;
  console.log('[Build] Compiling TypeScript with real tsc (strict typecheck enabled) ...');

  if (fs.existsSync(distDir)) {
    fs.rmSync(distDir, { recursive: true, force: true });
  }

  const tscBin = resolveTscScript();
  execFileSync(process.execPath, [tscBin, '--project', path.join(projectRoot, 'tsconfig.json')], {
    cwd: projectRoot,
    stdio: 'inherit'
  });

  // Explicitly copy ONLY runtime UI static assets (never launcher.cs / app.ico / app.manifest)
  const srcUiDir = path.join(srcDir, 'ui');
  const distUiDir = path.join(distDir, 'ui');
  if (fs.existsSync(srcUiDir)) {
    copyDirStrict(srcUiDir, distUiDir, (_full, name, isDir) => {
      if (isDir) return true;
      return /\.(html|css|js|svg|png|ico|json)$/i.test(name);
    });
  }

  console.log('[Build] Successfully compiled TypeScript and copied UI assets into dist/.');

  if (syncRelease && fs.existsSync(releaseDir)) {
    console.log('[Build] Synchronizing compiled modules to release/dist ...');
    if (fs.existsSync(releaseDist)) {
      fs.rmSync(releaseDist, { recursive: true, force: true });
    }
    copyDirStrict(distDir, releaseDist);
    console.log('[Build] Successfully synchronized release/dist.');
  }
}

function transpileTsToCjs(code, fileName = 'module.ts') {
  const ts = require('typescript');
  const out = ts.transpileModule(code, {
    fileName,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  });
  return out.outputText;
}

if (require.main === module) {
  runBuild();
}

module.exports = { runBuild, copyDirStrict, transpileTsToCjs };
