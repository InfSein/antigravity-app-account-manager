/**
 * 插件静默检查更新与一键更新模块
 * 通过 GitHub raw 元数据比对语义化版本号，并在发现新版本时支持 Git 或 Zip 方式更新
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawnSync } = require('child_process');
const {
  PLUGIN_INSTALL_DIR,
  REPO_OWNER,
  REPO_NAME,
  REPO_BRANCH,
  REPO_URL
} = require('./constants');
const { detectSystemProxy, requestUrl } = require('./http_client');
const { loadConfig, saveConfig } = require('./config_store');

const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..');
const IGNORE_COPY_NAMES = new Set(['.git', 'node_modules', '.vscode', '.idea', '.workbuddy', 'scratch']);

/**
 * 读取本地插件版本号（优先 package.json，其次 plugin.json）
 */
function getLocalVersion(pluginDir = DEFAULT_PLUGIN_ROOT) {
  for (const filename of ['package.json', 'plugin.json']) {
    const fullPath = path.join(pluginDir, filename);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim().replace(/^v/i, '');
      }
    } catch {}
  }
  return '0.0.0';
}

/**
 * 解析语义化版本字符串为 { major, minor, patch, pre }
 */
function parseSemver(verStr) {
  const cleaned = String(verStr || '').trim().replace(/^v/i, '');
  const [corePart, prePart = ''] = cleaned.split('-', 2);
  const nums = corePart.split('.').map((n) => parseInt(n, 10));
  return {
    major: Number.isFinite(nums[0]) ? nums[0] : 0,
    minor: Number.isFinite(nums[1]) ? nums[1] : 0,
    patch: Number.isFinite(nums[2]) ? nums[2] : 0,
    pre: prePart
  };
}

/**
 * 比较两个版本号（a > b 返回 1，a < b 返回 -1，相等返回 0）
 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

function execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || '').trim();
        reject(new Error(detail || err.message));
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

function copyDirRecursive(src, dest) {
  if (path.resolve(src) === path.resolve(dest)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (IGNORE_COPY_NAMES.has(entry.name) || entry.name.endsWith('.tmp') || entry.name.endsWith('.log')) {
      continue;
    }
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function findPluginRoot(extractDir) {
  if (fs.existsSync(path.join(extractDir, 'plugin.json'))) {
    return extractDir;
  }
  for (const entry of fs.readdirSync(extractDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const candidate = path.join(extractDir, entry.name);
      if (fs.existsSync(path.join(candidate, 'plugin.json'))) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * 静默检查远程是否有新版本可用
 */
async function checkForUpdates(options = {}) {
  const pluginDir = options.pluginDir || DEFAULT_PLUGIN_ROOT;
  const owner = options.owner || REPO_OWNER;
  const repo = options.repo || REPO_NAME;
  const branch = options.branch || REPO_BRANCH;
  const timeoutMs = options.timeoutMs || 8000;
  const saveTimestamp = options.saveTimestamp !== false;
  const localVersion = getLocalVersion(pluginDir);

  try {
    const targetUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/package.json?t=${Date.now()}`;
    const res = await requestUrl(targetUrl, {
      method: 'GET',
      headers: {
        'User-Agent': 'antigravity-app-account-manager',
        'Cache-Control': 'no-cache'
      },
      timeoutMs,
      fallbackToDirect: true
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`HTTP ${res.statusCode}`);
    }

    const remotePkg = JSON.parse(res.bodyBuffer.toString('utf8'));
    const latestVersion = remotePkg && typeof remotePkg.version === 'string'
      ? remotePkg.version.trim().replace(/^v/i, '')
      : '';

    if (!latestVersion) {
      throw new Error('远程版本信息缺失');
    }

    if (saveTimestamp) {
      try {
        saveConfig({ lastUpdateCheckAt: new Date().toISOString() }, options.configFile);
      } catch {}
    }

    const cfg = loadConfig(options.configFile);
    const hasUpdate = compareSemver(latestVersion, localVersion) > 0;
    const isDismissed = hasUpdate && cfg.dismissedUpdateVersion === latestVersion;

    return {
      ok: true,
      localVersion,
      latestVersion,
      hasUpdate,
      isDismissed,
      releaseUrl: REPO_URL
    };
  } catch (err) {
    return {
      ok: false,
      localVersion,
      latestVersion: '',
      hasUpdate: false,
      isDismissed: false,
      releaseUrl: REPO_URL,
      error: err && err.message ? err.message : '检查更新失败'
    };
  }
}

/**
 * 执行插件更新（存在 .git 时使用 git pull，否则下载仓库压缩包覆盖同步）
 */
async function performUpdate(options = {}) {
  const pluginDir = options.pluginDir || PLUGIN_INSTALL_DIR;
  const owner = options.owner || REPO_OWNER;
  const repo = options.repo || REPO_NAME;
  const branch = options.branch || REPO_BRANCH;
  const timeoutMs = options.timeoutMs || 30000;

  if (!fs.existsSync(pluginDir)) {
    fs.mkdirSync(pluginDir, { recursive: true });
  }

  const isGitRepo = fs.existsSync(path.join(pluginDir, '.git'));
  if (isGitRepo) {
    const proxyUrl = detectSystemProxy();
    const gitArgs = ['-C', pluginDir];
    if (proxyUrl) {
      gitArgs.push('-c', `http.proxy=${proxyUrl}`, '-c', `https.proxy=${proxyUrl}`);
    }
    gitArgs.push('pull', '--ff-only');
    await execFileAsync('git', gitArgs, { timeout: timeoutMs });
  } else {
    const zipUrl = `https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${branch}`;
    const res = await requestUrl(zipUrl, {
      method: 'GET',
      headers: {
        'User-Agent': 'antigravity-app-account-manager',
        'Cache-Control': 'no-cache'
      },
      timeoutMs,
      fallbackToDirect: true
    });

    if (res.statusCode < 200 || res.statusCode >= 300 || !res.bodyBuffer || res.bodyBuffer.length === 0) {
      throw new Error(`下载更新包失败 (HTTP ${res.statusCode})`);
    }

    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tempZip = path.join(os.tmpdir(), `agy-account-manager-update-${stamp}.zip`);
    const extractDir = path.join(os.tmpdir(), `agy-account-manager-extract-${stamp}`);

    try {
      fs.writeFileSync(tempZip, res.bodyBuffer);
      fs.mkdirSync(extractDir, { recursive: true });

      if (process.platform === 'win32') {
        const psCmd = `Expand-Archive -LiteralPath '${tempZip.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`;
        await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], { timeout: timeoutMs });
      } else {
        await execFileAsync('unzip', ['-o', '-q', tempZip, '-d', extractDir], { timeout: timeoutMs });
      }

      const sourceRoot = findPluginRoot(extractDir);
      if (!sourceRoot) {
        throw new Error('更新包结构异常，未找到 plugin.json');
      }
      copyDirRecursive(sourceRoot, pluginDir);
    } finally {
      try { fs.rmSync(tempZip, { force: true }); } catch {}
      try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch {}
    }
  }

  // 更新完成后清除旧的忽略版本标记
  try {
    saveConfig({ dismissedUpdateVersion: '' }, options.configFile);
  } catch {}

  return {
    ok: true,
    version: getLocalVersion(pluginDir),
    pluginDir
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--apply')) {
    performUpdate({ pluginDir: PLUGIN_INSTALL_DIR })
      .then((res) => {
        console.log(`✓ 插件代码已更新至 v${res.version}`);
        if (!args.includes('--no-install')) {
          const installScript = path.join(PLUGIN_INSTALL_DIR, 'install.js');
          if (fs.existsSync(installScript)) {
            const runRes = spawnSync(process.execPath, [installScript], { stdio: 'inherit' });
            process.exit(runRes.status || 0);
          }
        }
        process.exit(0);
      })
      .catch((err) => {
        console.error('更新失败:', err.message);
        process.exit(1);
      });
  } else {
    checkForUpdates({ pluginDir: DEFAULT_PLUGIN_ROOT })
      .then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exit(0);
      });
  }
}

module.exports = {
  getLocalVersion,
  parseSemver,
  compareSemver,
  checkForUpdates,
  performUpdate
};
