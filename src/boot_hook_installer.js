/**
 * Electron 主进程启动挂钩安装与卸载模块
 * 负责以无损、与其它插件（如 zh-cn-ui）兼容共存的方式，向 Antigravity 的 resources/app.asar
 * 的 dist/main.js 注入或剥离账号管理器的主进程启动入口。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execSync, spawn } = require('child_process');
const {
  ASAR_HOOK_MARKER,
  DEFAULT_ASAR_PATH,
  PLUGIN_INSTALL_DIR
} = require('./constants');

const OTHER_HOOK_LINE_RE = /^\/\*__AGY_[A-Z0-9_]+_BOOT_HOOK__\*\/[^\n]*\n/;

/**
 * 解析当前环境下的 Antigravity app.asar 路径
 */
function resolveAsarPath(customPath) {
  if (customPath) return customPath;
  if (process.env.AGY_ASAR_PATH) return process.env.AGY_ASAR_PATH;
  if (process.resourcesPath) {
    const electronAsar = path.join(process.resourcesPath, 'app.asar');
    if (fs.existsSync(electronAsar)) return electronAsar;
  }
  const candidates = [
    DEFAULT_ASAR_PATH,
    '/Applications/Antigravity.app/Contents/Resources/app.asar',
    '/usr/share/antigravity/resources/app.asar',
    '/opt/Antigravity/resources/app.asar'
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return DEFAULT_ASAR_PATH;
}

/**
 * 计算 Electron ASAR integrity 校验信息
 */
function computeIntegrity(buf) {
  const blockSize = 4 * 1024 * 1024;
  const blocks = [];
  for (let i = 0; i < buf.length; i += blockSize) {
    const slice = buf.subarray(i, Math.min(i + blockSize, buf.length));
    blocks.push(crypto.createHash('sha256').update(slice).digest('hex'));
  }
  if (blocks.length === 0) {
    blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  }
  return {
    algorithm: 'SHA256',
    hash: crypto.createHash('sha256').update(buf).digest('hex'),
    blockSize,
    blocks
  };
}

/**
 * 构建 4 字节对齐的 ASAR v4 头部缓冲区
 */
function buildAsarHeaderBuffer(jsonStr) {
  const strBuf = Buffer.from(jsonStr, 'utf8');
  const strLen = strBuf.length;
  const alignedStrLen = Math.ceil(strLen / 4) * 4;
  const u3 = strLen;
  const u2 = 4 + alignedStrLen;
  const u1 = 4 + u2;
  const u0 = 4;

  const headerBuf = Buffer.alloc(8 + u1, 0);
  headerBuf.writeUInt32LE(u0, 0);
  headerBuf.writeUInt32LE(u1, 4);
  headerBuf.writeUInt32LE(u2, 8);
  headerBuf.writeUInt32LE(u3, 12);
  strBuf.copy(headerBuf, 16);
  return headerBuf;
}

/**
 * 解析 ASAR 头部及 dist/main.js 元数据
 */
function parseAsar(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) {
    throw new Error('无效的 ASAR 文件缓冲区');
  }
  const u1 = buf.readUInt32LE(4);
  const u3 = buf.readUInt32LE(12);
  const dataOffset = 8 + u1;
  if (16 + u3 > buf.length || dataOffset > buf.length) {
    throw new Error('ASAR 头部越界或文件损坏');
  }
  const headerJson = buf.toString('utf8', 16, 16 + u3);
  const header = JSON.parse(headerJson);
  return { dataOffset, u3, header };
}

/**
 * 生成单行启动挂钩加载语句（以换行符结尾，优先读取全局插件目录，其次回退传入路径）
 */
function buildLoaderLine(hookScriptPath) {
  const fallbackPath = hookScriptPath || path.join(PLUGIN_INSTALL_DIR, 'src', 'main_boot_hook.js');
  const p1Expr = 'path.join(os.homedir(),".gemini","config","plugins","antigravity-account-manager","src","main_boot_hook.js")';
  return (
    `${ASAR_HOOK_MARKER}try{const fs=require("fs"),path=require("path"),os=require("os");` +
    `const p1=${p1Expr};const p2=${JSON.stringify(fallbackPath)};` +
    `if(fs.existsSync(p1))require(p1);else if(fs.existsSync(p2))require(p2);}catch(_){}\n`
  );
}

/**
 * 从源码中仅剥离本插件的挂钩行，保留其它插件的挂钩与原始换行格式
 */
function stripOurHookLines(code) {
  return String(code || '')
    .split(/(?<=\n)/)
    .filter((line) => !line.includes(ASAR_HOOK_MARKER))
    .join('');
}

/**
 * 将本插件挂钩行插入到正确位置：
 * 若首行已有其它插件的启动挂钩（如 /*__AGY_ZH_CN_BOOT_HOOK__* /），则插在第二行以保留其首行 128 字节检测。
 */
function insertLoaderLine(cleanCode, loaderLine) {
  const match = cleanCode.match(OTHER_HOOK_LINE_RE);
  if (match) {
    const firstLine = match[0];
    return firstLine + loaderLine + cleanCode.slice(firstLine.length);
  }
  return loaderLine + cleanCode;
}

/**
 * 读取 ASAR 中 dist/main.js 的前若干字节用于快速检测是否已安装挂钩
 */
function readMainProbe(targetAsarPath, maxBytes = 8192) {
  let fd = null;
  try {
    if (!fs.existsSync(targetAsarPath)) return '';
    fd = fs.openSync(targetAsarPath, 'r');
    const prefix = Buffer.alloc(16);
    if (fs.readSync(fd, prefix, 0, 16, 0) < 16) return '';
    const u1 = prefix.readUInt32LE(4);
    const u3 = prefix.readUInt32LE(12);
    const dataOffset = 8 + u1;
    const headerBuf = Buffer.alloc(u3);
    if (fs.readSync(fd, headerBuf, 0, u3, 16) < u3) return '';
    const header = JSON.parse(headerBuf.toString('utf8'));
    const mainEntry = header?.files?.dist?.files?.['main.js'];
    if (!mainEntry) return '';
    const mainStart = dataOffset + Number(mainEntry.offset);
    const probeLen = Math.min(maxBytes, Number(mainEntry.size));
    const probeBuf = Buffer.alloc(probeLen);
    fs.readSync(fd, probeBuf, 0, probeLen, mainStart);
    return probeBuf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * 检测目标 app.asar 是否已挂载本插件的启动挂钩
 */
function isBootHookInstalled(customAsarPath) {
  const targetPath = resolveAsarPath(customAsarPath);
  return readMainProbe(targetPath).includes(ASAR_HOOK_MARKER);
}

/**
 * 检测目标 app.asar 中的本插件挂钩是否已是最新版本
 */
function isBootHookUpToDate(customAsarPath, hookScriptPath) {
  const targetPath = resolveAsarPath(customAsarPath);
  const expectedLine = buildLoaderLine(hookScriptPath);
  const probe = readMainProbe(targetPath);
  return probe.includes(expectedLine);
}

/**
 * 检测 Windows 上是否有 Antigravity 主界面进程正在运行（排除 sidecar_sdk 伴随进程）
 */
function isAntigravityGuiRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const out = execSync(
      'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'Antigravity.exe\'\\" | Where-Object { $_.CommandLine -notlike \'*sidecar_sdk*\' -and $_.CommandLine -notlike \'*ELECTRON_RUN_AS_NODE*\' } | Select-Object -First 1 -ExpandProperty ProcessId"',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true }
    ).trim();
    return /^\d+$/.test(out);
  } catch {
    return false;
  }
}

function writeAllBytesSync(fd, buf) {
  let writtenTotal = 0;
  while (writtenTotal < buf.length) {
    const written = fs.writeSync(fd, buf, writtenTotal, buf.length - writtenTotal, writtenTotal);
    if (written <= 0) {
      throw new Error(`写入停滞: ${writtenTotal} / ${buf.length}`);
    }
    writtenTotal += written;
  }
  return writtenTotal;
}

/**
 * 安全写入 app.asar：
 * 优先使用原子临时文件重命名；若文件被运行中的 Antigravity 独占，绝不做会破坏内存偏移的原位覆盖，而是返回明确锁定错误。
 */
function writeAsarSafely(targetPath, finalBuf) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  let renameErr = null;
  try {
    fs.writeFileSync(tmpPath, finalBuf);
    fs.renameSync(tmpPath, targetPath);
    if (fs.statSync(targetPath).size === finalBuf.length) {
      return 'atomic-rename';
    }
  } catch (err) {
    renameErr = err;
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }

  // 若 Windows 上有 Antigravity 主进程正在运行，原位覆写会改变 dataOffset 引发崩溃，必须拒绝原位覆写
  if (process.platform === 'win32' && isAntigravityGuiRunning()) {
    const err = new Error('app.asar 正在被运行中的 Antigravity 进程占用，请退出 Antigravity 后重试或等待自动补写');
    err.code = 'ASAR_LOCKED_BY_APP';
    err.cause = renameErr;
    throw err;
  }

  // 非运行期且 rename 失败时（例如跨卷或特殊权限），尝试原位写入
  try {
    const fd = fs.openSync(targetPath, 'r+');
    try {
      const written = writeAllBytesSync(fd, finalBuf);
      if (written !== finalBuf.length) {
        throw new Error(`写入字节不完整: ${written} / ${finalBuf.length}`);
      }
      fs.ftruncateSync(fd, finalBuf.length);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.statSync(targetPath).size === finalBuf.length) {
      return 'in-place-verified';
    }
  } catch (inPlaceErr) {
    const err = new Error(`无法写入 ${targetPath}: ${(renameErr && renameErr.message) || inPlaceErr.message}`);
    err.code = renameErr && (renameErr.code === 'EBUSY' || renameErr.code === 'EPERM')
      ? 'ASAR_LOCKED_BY_APP'
      : 'ASAR_WRITE_FAILED';
    throw err;
  }

  return 'in-place-verified';
}

/**
 * 构建修改 dist/main.js 后的新 ASAR 缓冲区（若 dist/main.js 已在尾部则复用末尾空间防止体积膨胀）
 */
function rebuildAsarWithMainCode(currentBuf, newMainCode) {
  const { dataOffset, header } = parseAsar(currentBuf);
  const mainEntry = header?.files?.dist?.files?.['main.js'];
  if (!mainEntry) {
    throw new Error('app.asar 中未找到 dist/main.js');
  }

  const newMainBuf = Buffer.from(newMainCode, 'utf8');
  const oldOffset = Number(mainEntry.offset);
  const oldSize = Number(mainEntry.size);
  const isMainAtTail = (dataOffset + oldOffset + oldSize) === currentBuf.length;

  const payloadBuf = isMainAtTail
    ? currentBuf.subarray(dataOffset, dataOffset + oldOffset)
    : currentBuf.subarray(dataOffset);

  mainEntry.size = newMainBuf.length;
  mainEntry.offset = String(payloadBuf.length);
  mainEntry.integrity = computeIntegrity(newMainBuf);

  const newHeaderBuf = buildAsarHeaderBuffer(JSON.stringify(header));
  return Buffer.concat([newHeaderBuf, payloadBuf, newMainBuf]);
}

/**
 * 向 Antigravity 的 app.asar 安装（或更新）本插件主进程启动挂钩
 */
function installBootHook(options = {}) {
  const targetPath = resolveAsarPath(options.asarPath);
  const hookScriptPath = options.hookScriptPath || path.join(PLUGIN_INSTALL_DIR, 'src', 'main_boot_hook.js');
  const force = Boolean(options.force);

  if (!fs.existsSync(targetPath)) {
    return { ok: false, skipped: true, reason: 'ASAR_NOT_FOUND', asarPath: targetPath };
  }

  const currentBuf = fs.readFileSync(targetPath);
  const { dataOffset, header } = parseAsar(currentBuf);
  const mainEntry = header?.files?.dist?.files?.['main.js'];
  if (!mainEntry) {
    return { ok: false, skipped: true, reason: 'MAIN_JS_NOT_FOUND', asarPath: targetPath };
  }

  const mainStart = dataOffset + Number(mainEntry.offset);
  const currentMainCode = currentBuf.toString('utf8', mainStart, mainStart + Number(mainEntry.size));
  const loaderLine = buildLoaderLine(hookScriptPath);

  if (!force && currentMainCode.includes(loaderLine)) {
    return { ok: true, status: 'already-patched', asarPath: targetPath };
  }

  const cleanMainCode = stripOurHookLines(currentMainCode);
  const patchedMainCode = insertLoaderLine(cleanMainCode, loaderLine);
  if (patchedMainCode === currentMainCode) {
    return { ok: true, status: 'already-patched', asarPath: targetPath };
  }

  const finalBuf = rebuildAsarWithMainCode(currentBuf, patchedMainCode);
  const mode = writeAsarSafely(targetPath, finalBuf);
  return { ok: true, status: 'patched', mode, asarPath: targetPath };
}

/**
 * 仅从 app.asar 中剥离本插件的启动挂钩，绝不破坏其它插件（如 zh-cn-ui）的补丁
 */
function uninstallBootHook(options = {}) {
  const targetPath = resolveAsarPath(options.asarPath);
  if (!fs.existsSync(targetPath)) {
    return { ok: true, status: 'asar-not-found', asarPath: targetPath };
  }

  const currentBuf = fs.readFileSync(targetPath);
  const { dataOffset, header } = parseAsar(currentBuf);
  const mainEntry = header?.files?.dist?.files?.['main.js'];
  if (!mainEntry) {
    return { ok: true, status: 'main-js-not-found', asarPath: targetPath };
  }

  const mainStart = dataOffset + Number(mainEntry.offset);
  const currentMainCode = currentBuf.toString('utf8', mainStart, mainStart + Number(mainEntry.size));
  if (!currentMainCode.includes(ASAR_HOOK_MARKER)) {
    return { ok: true, status: 'not-patched', asarPath: targetPath };
  }

  const cleanMainCode = stripOurHookLines(currentMainCode);
  const finalBuf = rebuildAsarWithMainCode(currentBuf, cleanMainCode);
  const mode = writeAsarSafely(targetPath, finalBuf);
  return { ok: true, status: 'uninstalled', mode, asarPath: targetPath };
}

/**
 * 解析系统原生 node 可执行文件路径（避免在 Electron 宿主更新期间占用 Antigravity.exe）
 */
function resolveSystemNodeExe() {
  const execBase = path.basename(process.execPath || '').toLowerCase();
  if (execBase === 'node.exe' || execBase === 'node') {
    return process.execPath;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push(
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe')
    );
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter);
  const binName = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of pathDirs) {
    if (dir) candidates.push(path.join(dir.trim(), binName));
  }

  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

/**
 * 派生一次性短生命周期守护任务：在 Antigravity 释放 app.asar 锁或完成版本覆盖更新后自动写入挂钩
 */
function scheduleOneShotAsarPatch(options = {}) {
  const nodeExe = resolveSystemNodeExe();
  if (!nodeExe) return false;

  const targetAsar = resolveAsarPath(options.asarPath);
  const hookScriptPath = options.hookScriptPath || path.join(PLUGIN_INSTALL_DIR, 'src', 'main_boot_hook.js');
  const waitForUnpatched = Boolean(options.waitForUnpatched);
  const pidFile = path.join(os.tmpdir(), 'agy_account_manager_asar_watcher.pid');

  // 清理可能残留的旧观察进程，避免并发写入冲突
  try {
    if (fs.existsSync(pidFile)) {
      const oldPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      if (Number.isInteger(oldPid) && oldPid > 0 && oldPid !== process.pid) {
        try { process.kill(oldPid, 'SIGTERM'); } catch {}
      }
    }
  } catch {}

  const args = [
    __filename,
    '--watch-install',
    '--asar', targetAsar,
    '--hook', hookScriptPath
  ];
  if (waitForUnpatched) {
    args.push('--wait-unpatched');
  }

  try {
    const child = spawn(nodeExe, args, {
      cwd: os.tmpdir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    if (child.pid) {
      try { fs.writeFileSync(pidFile, String(child.pid), 'utf8'); } catch {}
    }
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function runWatchInstallCli(argv) {
  const getArgValue = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
  };
  const targetAsar = getArgValue('--asar') || resolveAsarPath();
  const hookScriptPath = getArgValue('--hook') || path.join(PLUGIN_INSTALL_DIR, 'src', 'main_boot_hook.js');
  const waitUnpatched = argv.includes('--wait-unpatched');
  const pidFile = path.join(os.tmpdir(), 'agy_account_manager_asar_watcher.pid');

  let ticks = 0;
  let busy = false;
  const maxTicks = 300; // 最长等待约 300 秒（5 分钟）

  const cleanup = () => {
    try {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {}
  };

  const timer = setInterval(() => {
    if (busy) return;
    ticks += 1;
    if (ticks > maxTicks) {
      clearInterval(timer);
      cleanup();
      process.exit(0);
    }
    busy = true;
    try {
      if (!fs.existsSync(targetAsar) || fs.statSync(targetAsar).size < 1024 * 1024) {
        busy = false;
        return;
      }
      if (waitUnpatched && isBootHookInstalled(targetAsar)) {
        busy = false;
        return;
      }
      const res = installBootHook({ asarPath: targetAsar, hookScriptPath, force: true });
      if (res && res.ok) {
        clearInterval(timer);
        cleanup();
        process.exit(0);
      }
    } catch {
      // 文件仍被占用时继续等待下一次轮询
    }
    busy = false;
  }, 1000);
}

if (require.main === module && process.argv.includes('--watch-install')) {
  runWatchInstallCli(process.argv.slice(2));
}

module.exports = {
  resolveAsarPath,
  computeIntegrity,
  buildAsarHeaderBuffer,
  parseAsar,
  buildLoaderLine,
  stripOurHookLines,
  insertLoaderLine,
  isBootHookInstalled,
  isBootHookUpToDate,
  isAntigravityGuiRunning,
  writeAsarSafely,
  rebuildAsarWithMainCode,
  installBootHook,
  uninstallBootHook,
  resolveSystemNodeExe,
  scheduleOneShotAsarPatch
};
