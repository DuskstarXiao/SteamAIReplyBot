const fs = require('fs');
const path = require('path');
const os = require('os');

// 1. Patch fs.realpathSync, fs.realpath, and fs.promises.realpath to avoid EPERM on Windows root drives
const origRealpathSync = fs.realpathSync;
fs.realpathSync = function (p, options) {
  try {
    return origRealpathSync(p, options);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return path.resolve(String(p));
    }
    throw err;
  }
};
fs.realpathSync.native = fs.realpathSync;

const origRealpath = fs.realpath;
fs.realpath = function (p, options, callback) {
  const hasOptions = typeof options !== 'function';
  const cb = hasOptions ? callback : options;
  const opt = hasOptions ? options : undefined;
  const wrappedCb = (err, resolved) => {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return cb(null, path.resolve(String(p)));
    }
    return cb(err, resolved);
  };
  try {
    if (opt !== undefined) {
      origRealpath(p, opt, wrappedCb);
    } else {
      origRealpath(p, wrappedCb);
    }
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return cb(null, path.resolve(String(p)));
    }
    throw err;
  }
};
fs.realpath.native = fs.realpath;

if (fs.promises && fs.promises.realpath) {
  const origPromisesRealpath = fs.promises.realpath;
  fs.promises.realpath = async function (p, options) {
    try {
      return await origPromisesRealpath(p, options);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        return path.resolve(String(p));
      }
      throw err;
    }
  };
}

// 2. Unified data/temp directory resolution matching launcher.cs and src/utils/paths.ts:
//    STEAM_AI_REPLYBOT_DATA_DIR > STEAM_BOT_DATA_DIR > (STEAM_BOT_APP_ROOT || STEAM_BOT_ROOT || cwd)/data
function resolvePlaywrightTemp() {
  const explicitDataDir =
    (process.env.STEAM_AI_REPLYBOT_DATA_DIR || '').trim() ||
    (process.env.STEAM_BOT_DATA_DIR || '').trim();
  const baseDataDir = explicitDataDir
    ? path.resolve(explicitDataDir)
    : path.resolve(
        (process.env.STEAM_BOT_APP_ROOT || '').trim() ||
          (process.env.STEAM_BOT_ROOT || '').trim() ||
          process.cwd(),
        'data'
      );
  const tempDir = path.join(baseDataDir, 'playwright-temp');
  try {
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }
  } catch {
    // Ignore initial mkdir error if handled later
  }
  return tempDir;
}

const customTempDir = resolvePlaywrightTemp();

// Redirect temp env vars for isolated browser/tool operations
process.env.TEMP = customTempDir;
process.env.TMP = customTempDir;
process.env.TMPDIR = customTempDir;
process.env.PLAYWRIGHT_ARTIFACTS_PATH = customTempDir;
process.env.PWTEST_SOCKETS_DIR = customTempDir;

try {
  Object.defineProperty(os, 'tmpdir', {
    value: () => customTempDir,
    writable: true,
    configurable: true
  });
} catch {
  // Ignore if os.tmpdir is non-configurable
}

// 3. Patch mkdtemp to redirect restricted system temp paths to customTempDir on EPERM
const origMkdtemp = fs.mkdtemp;
fs.mkdtemp = function (prefix, options, callback) {
  const hasOptions = typeof options !== 'function';
  const cb = hasOptions ? callback : options;
  const opt = hasOptions ? options : {};
  origMkdtemp(prefix, opt, (err, folder) => {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      const fallbackPrefix = path.join(customTempDir, path.basename(String(prefix)) || 'playwright-artifacts-');
      return origMkdtemp(fallbackPrefix, opt, cb);
    }
    return cb(err, folder);
  });
};

const origMkdtempSync = fs.mkdtempSync;
fs.mkdtempSync = function (prefix, options) {
  try {
    return origMkdtempSync(prefix, options);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      const fallbackPrefix = path.join(customTempDir, path.basename(String(prefix)) || 'playwright-artifacts-');
      return origMkdtempSync(fallbackPrefix, options);
    }
    throw err;
  }
};

if (fs.promises && fs.promises.mkdtemp) {
  const origPromisesMkdtemp = fs.promises.mkdtemp;
  fs.promises.mkdtemp = async function (prefix, options) {
    try {
      return await origPromisesMkdtemp(prefix, options);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        const fallbackPrefix = path.join(customTempDir, path.basename(String(prefix)) || 'playwright-artifacts-');
        return await origPromisesMkdtemp(fallbackPrefix, options);
      }
      throw err;
    }
  };
}

// 4. Lightweight .ts loader for running tests directly via Node when typescript is installed
if (require.extensions && !require.extensions['.ts']) {
  let tsCompiler = null;
  try {
    tsCompiler = require('typescript');
  } catch {}

  require.extensions['.ts'] = function (module, filename) {
    const source = fs.readFileSync(filename, 'utf8');
    if (tsCompiler) {
      const output = tsCompiler.transpileModule(source, {
        fileName: filename,
        compilerOptions: {
          module: tsCompiler.ModuleKind.CommonJS,
          target: tsCompiler.ScriptTarget.ES2022,
          esModuleInterop: true
        }
      });
      module._compile(output.outputText, filename);
      return;
    }
    module._compile(source, filename);
  };
}
