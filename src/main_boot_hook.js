/**
 * Electron 主进程启动挂钩模块
 * 在 Antigravity 2.33.0+ 默认关闭远程调试端口的情况下，通过 Electron 主进程生命周期
 * 直接向主窗口 WebContentsView / BrowserWindow 注入账号管理 UI 并提供双向通信桥接。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  CONSOLE_BRIDGE_PREFIX,
  PLUGIN_INSTALL_DIR
} = require('./constants');
const {
  appendPluginLog,
  AccountBridgeService
} = require('./bridge_handler');
const { initAccountStore } = require('./account_store');
const { scheduleOneShotAsarPatch } = require('./boot_hook_installer');

let electron = null;
try {
  const mod = require('electron');
  if (mod && typeof mod === 'object' && mod.app) {
    electron = mod;
  }
} catch {}

/**
 * 解析当前插件根目录（优先使用全局安装目录，回退当前源码上级目录）
 */
function resolvePluginRoot() {
  if (fs.existsSync(path.join(PLUGIN_INSTALL_DIR, 'src', 'ui_script.js'))) {
    return PLUGIN_INSTALL_DIR;
  }
  return path.resolve(__dirname, '..');
}

/**
 * 判断页面 URL 是否属于 Antigravity 主界面本地服务（排除外部网页、devtools、blank 与内置浏览器页面）
 */
function isAllowedHubUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  if (
    rawUrl === 'about:blank' ||
    rawUrl.startsWith('data:') ||
    rawUrl.startsWith('devtools://') ||
    rawUrl.startsWith('plugin://')
  ) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

/**
 * 判断目标 WebContents 是否为符合条件的主窗口视图（排除 <webview> 及内置浏览器隔离分区）
 */
function isEligibleHubWebContents(wc, defaultSession) {
  if (!wc) return false;
  if (typeof wc.isDestroyed === 'function' && wc.isDestroyed()) return false;
  try {
    if (typeof wc.getType === 'function') {
      const wcType = wc.getType();
      if (wcType !== 'window' && wcType !== 'browserView') return false;
    }
  } catch {}
  if (defaultSession && wc.session && wc.session !== defaultSession) {
    return false;
  }
  const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
  return isAllowedHubUrl(url);
}

/**
 * 兼容 Electron >= 35 单参数事件对象与旧版多参数签名的 console-message 消息提取
 */
function extractConsoleBridgePayload(args) {
  if (!Array.isArray(args) || args.length === 0) return null;
  const first = args[0];
  const rawMessage = (first && typeof first === 'object' && typeof first.message === 'string')
    ? first.message
    : (typeof args[2] === 'string' ? args[2] : '');
  if (!rawMessage || !rawMessage.startsWith(CONSOLE_BRIDGE_PREFIX)) {
    return null;
  }
  return rawMessage.slice(CONSOLE_BRIDGE_PREFIX.length);
}

/**
 * 清理指定插件目录下的 src 模块缓存，使在线更新后的 UI 脚本立即生效
 */
function clearPluginSrcCache(pluginRoot) {
  const srcPrefix = path.resolve(path.join(pluginRoot, 'src')) + path.sep;
  for (const cacheKey of Object.keys(require.cache)) {
    if (path.resolve(cacheKey).startsWith(srcPrefix)) {
      delete require.cache[cacheKey];
    }
  }
}

/**
 * 初始化 Electron 主进程挂钩（仅在 Electron 主进程环境且未重复加载时执行）
 */
function startMainBootHook() {
  if (!electron || !electron.app) return false;
  if (global.__AGY_ACCOUNT_MANAGER_BOOT_HOOK_LOADED__) return false;
  global.__AGY_ACCOUNT_MANAGER_BOOT_HOOK_LOADED__ = true;

  const pluginRoot = resolvePluginRoot();
  const log = (msg) => appendPluginLog('BootHook', msg);

  log(`主进程启动挂钩初始化, pluginRoot=${pluginRoot}`);

  try {
    initAccountStore();
  } catch (err) {
    log(`初始化账号存储异常: ${err.message}`);
  }

  let bridgeService = new AccountBridgeService({
    logTag: 'BootHook',
    pluginRoot,
    logger: log
  });

  const hookedHubWebContents = new Set();
  let postUpdateScheduled = false;

  const getBootInjectionCode = () => {
    return bridgeService.getInjectionCode('window.__agyAccountConsoleBridgeEnabled = true;\n');
  };

  const evaluateInWebContents = async (wc, expression) => {
    if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return;
    return wc.executeJavaScript(expression, true);
  };

  const broadcastScript = async (expression) => {
    for (const wc of Array.from(hookedHubWebContents)) {
      if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
        hookedHubWebContents.delete(wc);
        continue;
      }
      await evaluateInWebContents(wc, expression).catch(() => {});
    }
  };

  const handlePluginUpdated = async () => {
    try {
      const latestRoot = resolvePluginRoot();
      clearPluginSrcCache(latestRoot);
      const { AccountBridgeService: FreshBridgeService } = require(path.join(latestRoot, 'src', 'bridge_handler.js'));
      const prevState = bridgeService.getPublicUpdateState();
      bridgeService.stop();
      bridgeService = new FreshBridgeService({
        logTag: 'BootHook',
        pluginRoot: latestRoot,
        logger: log
      });
      bridgeService.updateState = {
        ...bridgeService.updateState,
        ...prevState,
        hasUpdate: false,
        isDismissed: false
      };
      await broadcastScript(getBootInjectionCode());
      log('已完成所有打开窗口的前端 UI 热重载');
    } catch (err) {
      log(`更新后热重载 UI 异常: ${err.message}`);
    }
  };

  const injectIntoWebContents = (wc) => {
    if (!wc || wc.__agyAccountManagerHooked) return;
    wc.__agyAccountManagerHooked = true;

    try {
      if (typeof wc.getType === 'function' && wc.getType() === 'webview') return;
    } catch {}

    wc.on('destroyed', () => {
      hookedHubWebContents.delete(wc);
    });

    wc.on('console-message', (...args) => {
      const payloadStr = extractConsoleBridgePayload(args);
      if (!payloadStr) return;
      bridgeService.handleBridgeCall(payloadStr, {
        evaluateInPage: (expr) => evaluateInWebContents(wc, expr),
        onPluginUpdated: handlePluginUpdated
      });
    });

    const tryInject = () => {
      const defaultSession = electron.session ? electron.session.defaultSession : null;
      if (!isEligibleHubWebContents(wc, defaultSession)) return;
      hookedHubWebContents.add(wc);
      evaluateInWebContents(wc, getBootInjectionCode()).catch((err) => {
        log(`向 WebContents 注入失败: ${err && err.message}`);
      });
    };

    wc.on('dom-ready', tryInject);
    wc.on('did-finish-load', tryInject);
    wc.on('did-navigate-in-page', tryInject);
  };

  const schedulePostUpdateIfPending = () => {
    if (postUpdateScheduled) return;
    try {
      const pendingDir = path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
        'antigravity-updater',
        'pending'
      );
      if (!fs.existsSync(pendingDir)) return;
      const files = fs.readdirSync(pendingDir);
      const hasUpdatePayload = files.some((f) => f.endsWith('.exe') || f === 'update-info.json');
      if (!hasUpdatePayload) return;

      const targetHookPath = path.join(resolvePluginRoot(), 'src', 'main_boot_hook.js');
      if (scheduleOneShotAsarPatch({ waitForUnpatched: true, hookScriptPath: targetHookPath })) {
        postUpdateScheduled = true;
        log('检测到待生效的 Antigravity 客户端更新，已调度退出后自动补写挂钩任务');
      }
    } catch {}
  };

  electron.app.on('web-contents-created', (_event, contents) => {
    injectIntoWebContents(contents);
  });

  electron.app.on('browser-window-created', (_event, win) => {
    if (win && win.webContents) {
      injectIntoWebContents(win.webContents);
    }
  });

  electron.app.on('before-quit', schedulePostUpdateIfPending);
  electron.app.on('will-quit', schedulePostUpdateIfPending);

  bridgeService.scheduleStartupUpdateCheck(async (updateState) => {
    if (updateState.hasUpdate && !updateState.isDismissed) {
      await broadcastScript(
        `window.__agyAccountManager && typeof window.__agyAccountManager.setUpdateInfo === 'function' && window.__agyAccountManager.setUpdateInfo(${JSON.stringify(updateState)});`
      );
    }
  });

  return true;
}

if (electron && electron.app) {
  startMainBootHook();
}

module.exports = {
  resolvePluginRoot,
  isAllowedHubUrl,
  isEligibleHubWebContents,
  extractConsoleBridgePayload,
  clearPluginSrcCache,
  startMainBootHook
};
