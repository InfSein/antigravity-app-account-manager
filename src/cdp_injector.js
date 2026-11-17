/**
 * CDP 远程注入与双向通信管理模块 (带详细执行日志、配置持久化与启动静默检查更新)
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const {
  DEVTOOLS_PORT_FILE,
  BRIDGE_NAME,
  AGY_CONFIG_DIR,
  LOG_FILE,
  PLUGIN_INSTALL_DIR,
  REPO_URL
} = require('./constants');
const {
  initAccountStore,
  getPublicAccounts,
  removeAccount,
  upsertAccount,
  ensureAccountsAvatars
} = require('./account_store');
const { switchAccount } = require('./account_switcher');
const { startOAuthFlow } = require('./oauth_service');
const { getClientInjectionScript } = require('./ui_script');
const { loadConfig, saveConfig } = require('./config_store');
const { normalizeLang } = require('./i18n');
const { checkForUpdates, performUpdate, getLocalVersion } = require('./updater');

function log(msg) {
  const str = `[${new Date().toISOString()}] [CDP] ${msg}\n`;
  try {
    if (!fs.existsSync(AGY_CONFIG_DIR)) {
      fs.mkdirSync(AGY_CONFIG_DIR, { recursive: true });
    }
    fs.appendFileSync(LOG_FILE, str, 'utf8');
  } catch {}
  console.log('[CDP]', msg);
}

class CdpInjector {
  constructor() {
    this.ws = null;
    this.msgId = 0;
    this.pendingCdp = new Map();
    this.activePort = null;
    this.reconnectTimer = null;
    this.startupUpdateTimer = null;
    this.isConnecting = false;
    this.hasScheduledUpdateCheck = false;
    this.newDocScriptId = null;
    this.updateState = {
      checked: false,
      hasUpdate: false,
      localVersion: getLocalVersion(),
      latestVersion: '',
      isDismissed: false,
      releaseUrl: REPO_URL
    };
  }

  getPublicUpdateState() {
    return { ...this.updateState };
  }

  getInjectionCode() {
    const cfg = loadConfig();
    return getClientInjectionScript({
      lang: cfg.language,
      updateInfo: this.getPublicUpdateState()
    });
  }

  async refreshNewDocumentScript() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      if (this.newDocScriptId) {
        await this.sendCdpCommand('Page.removeScriptToEvaluateOnNewDocument', {
          identifier: this.newDocScriptId
        }).catch(() => {});
        this.newDocScriptId = null;
      }
      const res = await this.sendCdpCommand('Page.addScriptToEvaluateOnNewDocument', {
        source: this.getInjectionCode()
      });
      if (res && res.identifier) {
        this.newDocScriptId = res.identifier;
      }
    } catch {}
  }

  scheduleStartupUpdateCheck() {
    if (this.hasScheduledUpdateCheck) return;
    this.hasScheduledUpdateCheck = true;
    // 延迟 2.5s 静默发起，避免阻塞启动阶段主渲染连接
    this.startupUpdateTimer = setTimeout(() => {
      this.startupUpdateTimer = null;
      this.runSilentStartupUpdateCheck();
    }, 2500);
  }

  async runSilentStartupUpdateCheck() {
    try {
      log('启动静默检查更新...');
      const res = await checkForUpdates({ timeoutMs: 8000 });
      if (!res.ok) {
        log(`静默检查更新跳过/失败: ${res.error || 'unknown'}`);
        return;
      }

      this.updateState = {
        checked: true,
        hasUpdate: !!res.hasUpdate,
        localVersion: res.localVersion,
        latestVersion: res.latestVersion,
        isDismissed: !!res.isDismissed,
        releaseUrl: res.releaseUrl || REPO_URL
      };
      log(`静默检查更新完成: local=${res.localVersion}, remote=${res.latestVersion}, hasUpdate=${res.hasUpdate}, dismissed=${res.isDismissed}`);

      await this.refreshNewDocumentScript();
      if (this.ws && this.ws.readyState === WebSocket.OPEN && res.hasUpdate && !res.isDismissed) {
        await this.evaluate(
          `window.__agyAccountManager && typeof window.__agyAccountManager.setUpdateInfo === 'function' && window.__agyAccountManager.setUpdateInfo(${JSON.stringify(this.getPublicUpdateState())});`
        ).catch(() => {});
      }
    } catch (err) {
      log(`静默检查更新异常: ${err.message}`);
    }
  }

  readDevToolsPort() {
    if (!fs.existsSync(DEVTOOLS_PORT_FILE)) return null;
    try {
      const content = fs.readFileSync(DEVTOOLS_PORT_FILE, 'utf8').trim();
      const lines = content.split(/\r?\n/);
      if (lines.length > 0) {
        const port = parseInt(lines[0].trim(), 10);
        return Number.isInteger(port) && port > 0 ? port : null;
      }
    } catch {}
    return null;
  }

  fetchMainTarget(port) {
    return new Promise((resolve) => {
      const req = http.get(`http://127.0.0.1:${port}/json/list`, (res) => {
        let raw = '';
        res.on('data', chunk => raw += chunk);
        res.on('end', () => {
          try {
            const targets = JSON.parse(raw);
            const mainPage = targets.find(t => t.type === 'page' && (t.url.includes('127.0.0.1') || t.url.includes('antigravity')));
            resolve(mainPage || targets.find(t => t.type === 'page') || null);
          } catch {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.setTimeout(3000, () => {
        req.destroy();
        resolve(null);
      });
    });
  }

  sendCdpCommand(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('CDP WebSocket 未就绪'));
      }
      const id = ++this.msgId;
      this.pendingCdp.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pendingCdp.delete(id);
        reject(err);
      }
      setTimeout(() => {
        if (this.pendingCdp.has(id)) {
          this.pendingCdp.delete(id);
          reject(new Error(`CDP 命令 ${method} 超时`));
        }
      }, 10000);
    });
  }

  async evaluate(expression) {
    return this.sendCdpCommand('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    });
  }

  /**
   * 触发 language_server 重新同步凭据，并同步更新 nativeStorage 登录状态防止弹出安全提示弹窗
   */
  async triggerLanguageServerSync(email = '') {
    try {
      const safeEmail = JSON.stringify(email || '');
      await this.evaluate(`
        (async () => {
          try {
            const targetEmail = ${safeEmail};
            if (targetEmail && window.nativeStorage && typeof window.nativeStorage.updateItems === 'function') {
              await window.nativeStorage.updateItems({
                'agy.onboarding.lastLoginUsername': targetEmail,
                'agy.onboarding.lastLoginIsGcpTos': 'false',
                'agy.onboarding.welcomeModalSeen': 'true'
              });
            }
            const csrf = window.__APP_CONFIG__ && window.__APP_CONFIG__.csrfToken;
            if (csrf) {
              const payload = new TextEncoder().encode('{}');
              const buf = new Uint8Array(5 + payload.length);
              const len = payload.length;
              buf[1] = (len >> 24) & 0xff;
              buf[2] = (len >> 16) & 0xff;
              buf[3] = (len >> 8) & 0xff;
              buf[4] = len & 0xff;
              buf.set(payload, 5);
              await fetch('/exa.language_server_pb.LanguageServerService/GetAuthStatus', {
                method: 'POST',
                headers: {
                  'content-type': 'application/grpc-web+json',
                  'x-codeium-csrf-token': csrf,
                  'x-grpc-web': '1'
                },
                body: buf
              });
            }
            if (targetEmail && window.nativeStorage && typeof window.nativeStorage.updateItems === 'function') {
              await window.nativeStorage.updateItems({
                'agy.onboarding.lastLoginUsername': targetEmail,
                'agy.onboarding.lastLoginIsGcpTos': 'false',
                'agy.onboarding.welcomeModalSeen': 'true'
              });
            }
          } catch (e) {}
        })()
      `);
    } catch {}
  }

  async handleBridgeCall(payloadStr) {
    log(`收到前端 Bridge 请求: ${payloadStr}`);
    let req;
    try {
      req = JSON.parse(payloadStr);
    } catch (e) {
      log(`解析前端 Bridge 请求失败: ${e.message}`);
      return;
    }

    const { id, action, payload } = req;
    let result = null;
    let error = null;

    try {
      switch (action) {
        case 'get_accounts': {
          log('处理 get_accounts 操作');
          initAccountStore();
          await ensureAccountsAvatars();
          const cfg = loadConfig();
          result = {
            ...getPublicAccounts(),
            config: { language: cfg.language },
            updateInfo: this.getPublicUpdateState()
          };
          break;
        }
        case 'set_config': {
          log(`处理 set_config: ${JSON.stringify(payload || {})}`);
          const patch = {};
          if (payload && typeof payload.language === 'string') {
            patch.language = normalizeLang(payload.language);
          }
          if (payload && typeof payload.dismissedUpdateVersion === 'string') {
            patch.dismissedUpdateVersion = payload.dismissedUpdateVersion;
          }
          const updatedCfg = saveConfig(patch);
          await this.refreshNewDocumentScript();
          result = { success: true, config: updatedCfg };
          break;
        }
        case 'dismiss_update': {
          const ver = (payload && typeof payload.version === 'string')
            ? payload.version
            : this.updateState.latestVersion;
          log(`处理 dismiss_update: ${ver}`);
          saveConfig({ dismissedUpdateVersion: ver || '' });
          this.updateState.isDismissed = true;
          await this.refreshNewDocumentScript();
          result = { success: true };
          break;
        }
        case 'perform_update': {
          log('处理 perform_update: 开始更新插件...');
          const updateRes = await performUpdate({ pluginDir: PLUGIN_INSTALL_DIR });
          this.updateState = {
            checked: true,
            hasUpdate: false,
            localVersion: updateRes.version,
            latestVersion: updateRes.version,
            isDismissed: false,
            releaseUrl: REPO_URL
          };
          result = { ok: true, version: updateRes.version };

          // 延迟拉起 install.js 重启守护进程并热注入最新 UI
          const installScript = path.join(PLUGIN_INSTALL_DIR, 'install.js');
          if (fs.existsSync(installScript)) {
            setTimeout(() => {
              try {
                const child = spawn(process.execPath, [installScript], {
                  detached: true,
                  stdio: 'ignore',
                  windowsHide: true
                });
                child.unref();
              } catch (spawnErr) {
                log(`拉起 install.js 失败: ${spawnErr.message}`);
              }
            }, 350);
          }
          break;
        }
        case 'switch_account': {
          log(`处理 switch_account: ${payload && payload.email}`);
          result = await switchAccount(payload.email, async (targetEmail) => {
            await this.triggerLanguageServerSync(targetEmail);
          });
          break;
        }
        case 'add_account': {
          log('处理 add_account: 开始启动 OAuth 流程...');
          const activeLang = (payload && payload.lang) || loadConfig().language;
          const authRes = await startOAuthFlow(activeLang);
          const { tokens, userInfo } = authRes;
          log(`OAuth 流程成功，获得用户信息: ${userInfo.email}`);
          upsertAccount(userInfo.email, userInfo.name || userInfo.email.split('@')[0], userInfo.picture || '', tokens);
          await switchAccount(userInfo.email, async (targetEmail) => {
            await this.triggerLanguageServerSync(targetEmail);
          });
          result = { email: userInfo.email, name: userInfo.name, picture: userInfo.picture };
          break;
        }
        case 'remove_account': {
          log(`处理 remove_account: ${payload && payload.email}`);
          const remRes = removeAccount(payload.email);
          if (remRes && remRes.nextEmailToSwitch) {
            log(`被删除账号为当前激活账号，自动切至剩余账号: ${remRes.nextEmailToSwitch}`);
            await switchAccount(remRes.nextEmailToSwitch, async (targetEmail) => {
              await this.triggerLanguageServerSync(targetEmail);
            });
          }
          result = { success: !!remRes };
          break;
        }
        default:
          throw new Error(`未知的操作类型: ${action}`);
      }
    } catch (err) {
      log(`Bridge 操作 ${action} 异常: ${err.stack || err.message}`);
      error = err.message || String(err);
    }

    const callbackPayload = JSON.stringify(error ? { error } : result);
    try {
      await this.evaluate(`window.__agyAccountCallback(${id}, ${callbackPayload});`);
      log(`回调 ${id} 已回传前端`);
    } catch (cbErr) {
      log(`发送回调响应失败: ${cbErr.message}`);
    }
  }

  connectAndInject() {
    if (this.isConnecting) return Promise.resolve();
    this.isConnecting = true;

    return new Promise(async (resolve) => {
      try {
        const port = this.readDevToolsPort();
        if (!port) {
          this.isConnecting = false;
          this.scheduleReconnect(3000);
          return resolve();
        }

        const target = await this.fetchMainTarget(port);
        if (!target || !target.webSocketDebuggerUrl) {
          this.isConnecting = false;
          this.scheduleReconnect(3000);
          return resolve();
        }

        if (this.ws && this.ws.readyState === WebSocket.OPEN && this.activePort === port) {
          this.isConnecting = false;
          return resolve();
        }

        this.closeSocket();

        log(`连接到 CDP WebSocket: ${target.webSocketDebuggerUrl}`);
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        this.ws = ws;
        this.activePort = port;
        this.newDocScriptId = null;

        let resolved = false;
        const markResolved = () => {
          if (!resolved) {
            resolved = true;
            this.isConnecting = false;
            resolve();
          }
        };

        ws.onopen = async () => {
          try {
            log('CDP 连接建立成功，注册 Binding 与注入脚本...');
            await this.sendCdpCommand('Runtime.enable');
            await this.sendCdpCommand('Page.enable');
            await this.sendCdpCommand('Runtime.addBinding', { name: BRIDGE_NAME });

            await this.refreshNewDocumentScript();
            await this.evaluate(this.getInjectionCode());
            log('注入脚本 evaluate 完成');
            markResolved();
          } catch (setupErr) {
            log(`设置注入脚本失败: ${setupErr.message}`);
            markResolved();
          }
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data);
            if (msg.id && this.pendingCdp.has(msg.id)) {
              const { resolve: cdpResolve, reject: cdpReject } = this.pendingCdp.get(msg.id);
              this.pendingCdp.delete(msg.id);
              if (msg.error) cdpReject(new Error(msg.error.message || 'CDP Error'));
              else cdpResolve(msg.result);
            }

            if (msg.method === 'Runtime.bindingCalled' && msg.params && msg.params.name === BRIDGE_NAME) {
              this.handleBridgeCall(msg.params.payload);
            }

            if (msg.method === 'Page.frameNavigated' || msg.method === 'Page.loadEventFired') {
              this.sendCdpCommand('Runtime.addBinding', { name: BRIDGE_NAME }).catch(() => {});
              this.evaluate(this.getInjectionCode()).catch(() => {});
            }
          } catch (parseErr) {
            log(`消息解析异常: ${parseErr.message}`);
          }
        };

        ws.onclose = () => {
          log('CDP 连接关闭');
          this.closeSocket();
          this.scheduleReconnect(800);
          markResolved();
        };

        ws.onerror = (err) => {
          log(`CDP 连接错误: ${err && err.message}`);
          this.closeSocket();
          this.scheduleReconnect(800);
          markResolved();
        };
      } catch (err) {
        log(`connectAndInject 异常: ${err.message}`);
        this.isConnecting = false;
        this.scheduleReconnect(800);
        resolve();
      }
    });
  }

  scheduleReconnect(ms) {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.connectAndInject();
      }
    }, ms);
  }

  closeSocket() {
    this.newDocScriptId = null;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  start() {
    initAccountStore();
    this.connectAndInject();
    this.scheduleStartupUpdateCheck();
    setInterval(() => {
      if (!this.isConnecting && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
        this.connectAndInject();
      }
    }, 5000);
  }

  stop() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.startupUpdateTimer) clearTimeout(this.startupUpdateTimer);
    this.closeSocket();
  }
}

module.exports = {
  CdpInjector
};
