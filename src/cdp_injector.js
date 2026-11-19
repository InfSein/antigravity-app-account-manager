/**
 * CDP 远程注入与双向通信管理模块
 * 当 Antigravity 存在 DevToolsActivePort 调试端口时（旧版或显式开启 --remote-debugging-port），
 * 负责建立 WebSocket 连接、注册 Binding、执行热注入并共享统一的前后端业务桥接。
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const {
  DEVTOOLS_PORT_FILE,
  BRIDGE_NAME,
  PLUGIN_INSTALL_DIR
} = require('./constants');
const { initAccountStore } = require('./account_store');
const {
  appendPluginLog,
  AccountBridgeService
} = require('./bridge_handler');
const { resolveSystemNodeExe } = require('./boot_hook_installer');

function log(msg) {
  appendPluginLog('CDP', msg);
  console.log('[CDP]', msg);
}

class CdpInjector {
  constructor() {
    this.ws = null;
    this.msgId = 0;
    this.pendingCdp = new Map();
    this.activePort = null;
    this.reconnectTimer = null;
    this.pollTimer = null;
    this.isConnecting = false;
    this.hasLoggedMissingPort = false;
    this.newDocScriptId = null;
    this.bridgeService = new AccountBridgeService({
      logTag: 'CDP',
      logger: log
    });
  }

  get updateState() {
    return this.bridgeService.updateState;
  }

  set updateState(val) {
    this.bridgeService.updateState = val;
  }

  getPublicUpdateState() {
    return this.bridgeService.getPublicUpdateState();
  }

  getInjectionCode() {
    return this.bridgeService.getInjectionCode();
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
    this.bridgeService.scheduleStartupUpdateCheck(async (updateState) => {
      await this.refreshNewDocumentScript();
      if (this.ws && this.ws.readyState === WebSocket.OPEN && updateState.hasUpdate && !updateState.isDismissed) {
        await this.evaluate(
          `window.__agyAccountManager && typeof window.__agyAccountManager.setUpdateInfo === 'function' && window.__agyAccountManager.setUpdateInfo(${JSON.stringify(updateState)});`
        ).catch(() => {});
      }
    });
  }

  async runSilentStartupUpdateCheck() {
    await this.bridgeService.runSilentStartupUpdateCheck(async (updateState) => {
      await this.refreshNewDocumentScript();
      if (this.ws && this.ws.readyState === WebSocket.OPEN && updateState.hasUpdate && !updateState.isDismissed) {
        await this.evaluate(
          `window.__agyAccountManager && typeof window.__agyAccountManager.setUpdateInfo === 'function' && window.__agyAccountManager.setUpdateInfo(${JSON.stringify(updateState)});`
        ).catch(() => {});
      }
    });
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

  async triggerLanguageServerSync(email = '') {
    await this.bridgeService.triggerLanguageServerSync((expr) => this.evaluate(expr), email);
  }

  spawnPostUpdateInstall() {
    const installScript = path.join(PLUGIN_INSTALL_DIR, 'install.js');
    if (!fs.existsSync(installScript)) return;
    const nodeExe = resolveSystemNodeExe();
    const execCmd = nodeExe || process.execPath;
    const env = nodeExe
      ? process.env
      : Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });

    setTimeout(() => {
      try {
        const child = spawn(execCmd, [installScript], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env
        });
        child.unref();
      } catch (spawnErr) {
        log(`拉起 install.js 失败: ${spawnErr.message}`);
      }
    }, 350);
  }

  async handleBridgeCall(payloadStr) {
    await this.bridgeService.handleBridgeCall(payloadStr, {
      evaluateInPage: (expr) => this.evaluate(expr),
      onConfigUpdated: () => this.refreshNewDocumentScript(),
      onPluginUpdated: () => this.spawnPostUpdateInstall()
    });
  }

  connectAndInject() {
    if (this.isConnecting) return Promise.resolve();
    this.isConnecting = true;

    return new Promise(async (resolve) => {
      try {
        const port = this.readDevToolsPort();
        if (!port) {
          if (!this.hasLoggedMissingPort) {
            this.hasLoggedMissingPort = true;
            log('未检测到 DevToolsActivePort（Antigravity 2.33.0+ 默认关闭远程调试端口），CDP 通道处于待命状态');
          }
          this.isConnecting = false;
          this.scheduleReconnect(5000);
          return resolve();
        }

        this.hasLoggedMissingPort = false;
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
            this.scheduleStartupUpdateCheck();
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
    this.pollTimer = setInterval(() => {
      if (!this.isConnecting && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
        this.connectAndInject();
      }
    }, 5000);
  }

  stop() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.bridgeService.stop();
    this.closeSocket();
  }
}

module.exports = {
  CdpInjector
};
