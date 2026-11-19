/**
 * 账号管理器前后端双向通信业务核心模块
 * 为 CDP 注入通道与 Electron 主进程启动挂钩通道提供统一的消息分发、
 * 更新检查调度与 Language Server 状态同步脚本。
 */
const fs = require('fs');
const path = require('path');
const {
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

function appendPluginLog(tag, msg) {
  const str = `[${new Date().toISOString()}] [${tag}] ${msg}\n`;
  try {
    if (!fs.existsSync(AGY_CONFIG_DIR)) {
      fs.mkdirSync(AGY_CONFIG_DIR, { recursive: true });
    }
    fs.appendFileSync(LOG_FILE, str, 'utf8');
  } catch {}
}

/**
 * 构建触发 language_server 重新同步凭据并更新 nativeStorage 的前端执行脚本
 */
function buildTriggerLanguageServerSyncScript(email = '') {
  const safeEmail = JSON.stringify(email || '');
  return `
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
  `;
}

class AccountBridgeService {
  constructor(options = {}) {
    this.logTag = options.logTag || 'Bridge';
    this.pluginRoot = options.pluginRoot || path.resolve(__dirname, '..');
    this.logger = typeof options.logger === 'function'
      ? options.logger
      : (msg) => {
          appendPluginLog(this.logTag, msg);
          console.log(`[${this.logTag}]`, msg);
        };
    this.startupUpdateTimer = null;
    this.hasScheduledUpdateCheck = false;
    this.updateState = {
      checked: false,
      hasUpdate: false,
      localVersion: getLocalVersion(this.pluginRoot),
      latestVersion: '',
      isDismissed: false,
      releaseUrl: REPO_URL
    };
  }

  log(msg) {
    this.logger(msg);
  }

  getPublicUpdateState() {
    return { ...this.updateState };
  }

  getInjectionCode(extraPrefix = '') {
    const cfg = loadConfig();
    const uiCode = getClientInjectionScript({
      lang: cfg.language,
      updateInfo: this.getPublicUpdateState()
    });
    return extraPrefix ? `${extraPrefix}${uiCode}` : uiCode;
  }

  scheduleStartupUpdateCheck(onUpdateResult) {
    if (this.hasScheduledUpdateCheck) return;
    this.hasScheduledUpdateCheck = true;
    // 延迟 2.5s 静默发起，避免阻塞启动阶段主渲染连接
    this.startupUpdateTimer = setTimeout(() => {
      this.startupUpdateTimer = null;
      this.runSilentStartupUpdateCheck(onUpdateResult);
    }, 2500);
  }

  async runSilentStartupUpdateCheck(onUpdateResult) {
    try {
      this.log('启动静默检查更新...');
      const res = await checkForUpdates({ pluginDir: this.pluginRoot, timeoutMs: 8000 });
      if (!res.ok) {
        this.log(`静默检查更新跳过/失败: ${res.error || 'unknown'}`);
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
      this.log(`静默检查更新完成: local=${res.localVersion}, remote=${res.latestVersion}, hasUpdate=${res.hasUpdate}, dismissed=${res.isDismissed}`);

      if (typeof onUpdateResult === 'function') {
        await onUpdateResult(this.getPublicUpdateState());
      }
    } catch (err) {
      this.log(`静默检查更新异常: ${err.message}`);
    }
  }

  stop() {
    if (this.startupUpdateTimer) {
      clearTimeout(this.startupUpdateTimer);
      this.startupUpdateTimer = null;
    }
  }

  async triggerLanguageServerSync(evaluateInPage, email = '') {
    if (typeof evaluateInPage !== 'function') return;
    try {
      await evaluateInPage(buildTriggerLanguageServerSyncScript(email));
    } catch {}
  }

  async handleBridgeCall(payloadStr, ctx = {}) {
    this.log(`收到前端 Bridge 请求: ${payloadStr}`);
    let req;
    try {
      req = JSON.parse(payloadStr);
    } catch (e) {
      this.log(`解析前端 Bridge 请求失败: ${e.message}`);
      return;
    }

    const { id, action, payload } = req;
    let result = null;
    let error = null;

    const evaluateInPage = ctx.evaluateInPage;
    const onConfigUpdated = ctx.onConfigUpdated;
    const onPluginUpdated = ctx.onPluginUpdated;

    try {
      switch (action) {
        case 'get_accounts': {
          this.log('处理 get_accounts 操作');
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
          this.log(`处理 set_config: ${JSON.stringify(payload || {})}`);
          const patch = {};
          if (payload && typeof payload.language === 'string') {
            patch.language = normalizeLang(payload.language);
          }
          if (payload && typeof payload.dismissedUpdateVersion === 'string') {
            patch.dismissedUpdateVersion = payload.dismissedUpdateVersion;
          }
          const updatedCfg = saveConfig(patch);
          if (typeof onConfigUpdated === 'function') {
            await onConfigUpdated(updatedCfg);
          }
          result = { success: true, config: updatedCfg };
          break;
        }
        case 'dismiss_update': {
          const ver = (payload && typeof payload.version === 'string')
            ? payload.version
            : this.updateState.latestVersion;
          this.log(`处理 dismiss_update: ${ver}`);
          const updatedCfg = saveConfig({ dismissedUpdateVersion: ver || '' });
          this.updateState.isDismissed = true;
          if (typeof onConfigUpdated === 'function') {
            await onConfigUpdated(updatedCfg);
          }
          result = { success: true };
          break;
        }
        case 'perform_update': {
          this.log('处理 perform_update: 开始更新插件...');
          const targetDir = fs.existsSync(PLUGIN_INSTALL_DIR) ? PLUGIN_INSTALL_DIR : this.pluginRoot;
          const updateRes = await performUpdate({ pluginDir: targetDir });
          this.updateState = {
            checked: true,
            hasUpdate: false,
            localVersion: updateRes.version,
            latestVersion: updateRes.version,
            isDismissed: false,
            releaseUrl: REPO_URL
          };
          result = { ok: true, version: updateRes.version };
          if (typeof onPluginUpdated === 'function') {
            await onPluginUpdated(updateRes);
          }
          break;
        }
        case 'switch_account': {
          this.log(`处理 switch_account: ${payload && payload.email}`);
          result = await switchAccount(payload && payload.email, async (targetEmail) => {
            await this.triggerLanguageServerSync(evaluateInPage, targetEmail);
          });
          break;
        }
        case 'add_account': {
          this.log('处理 add_account: 开始启动 OAuth 流程...');
          const activeLang = (payload && payload.lang) || loadConfig().language;
          const authRes = await startOAuthFlow(activeLang);
          const { tokens, userInfo } = authRes;
          this.log(`OAuth 流程成功，获得用户信息: ${userInfo.email}`);
          upsertAccount(userInfo.email, userInfo.name || userInfo.email.split('@')[0], userInfo.picture || '', tokens);
          await switchAccount(userInfo.email, async (targetEmail) => {
            await this.triggerLanguageServerSync(evaluateInPage, targetEmail);
          });
          result = { email: userInfo.email, name: userInfo.name, picture: userInfo.picture };
          break;
        }
        case 'remove_account': {
          this.log(`处理 remove_account: ${payload && payload.email}`);
          const remRes = removeAccount(payload && payload.email);
          if (remRes && remRes.nextEmailToSwitch) {
            this.log(`被删除账号为当前激活账号，自动切至剩余账号: ${remRes.nextEmailToSwitch}`);
            await switchAccount(remRes.nextEmailToSwitch, async (targetEmail) => {
              await this.triggerLanguageServerSync(evaluateInPage, targetEmail);
            });
          }
          result = { success: !!remRes };
          break;
        }
        default:
          throw new Error(`未知的操作类型: ${action}`);
      }
    } catch (err) {
      this.log(`Bridge 操作 ${action} 异常: ${err.stack || err.message}`);
      error = err.message || String(err);
    }

    const callbackPayload = JSON.stringify(error ? { error } : result);
    try {
      if (typeof ctx.sendCallback === 'function') {
        await ctx.sendCallback(id, callbackPayload);
      } else if (typeof evaluateInPage === 'function') {
        await evaluateInPage(`window.__agyAccountCallback && window.__agyAccountCallback(${Number(id)}, ${callbackPayload});`);
      }
      this.log(`回调 ${id} 已回传前端`);
    } catch (cbErr) {
      this.log(`发送回调响应失败: ${cbErr.message}`);
    }
  }
}

module.exports = {
  appendPluginLog,
  buildTriggerLanguageServerSyncScript,
  AccountBridgeService
};
