/**
 * 前端界面注入脚本
 * 在 Antigravity 2.0 桌面端界面的左下角设置按钮上方插入 Google 账号按钮与多账号管理浮层
 */
const fs = require('fs');
const path = require('path');
const {
  BRIDGE_NAME,
  CONSOLE_BRIDGE_PREFIX,
  SETTINGS_BUTTON_SELECTOR,
  ACCOUNT_BTN_ID,
  POPOVER_ID
} = require('./constants');
const { SUPPORTED_LANGUAGES, I18N_MESSAGES, normalizeLang } = require('./i18n');

function getPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    if (pkg && pkg.version) return String(pkg.version);
  } catch {}
  return '1.1.2';
}

function getClientInjectionScript(initialOptions = {}) {
  const uiVersion = getPackageVersion();
  const initialLang = normalizeLang(initialOptions.lang || 'en');
  const initialUpdateInfo = initialOptions.updateInfo || null;

  return `(function() {
  const UI_VERSION = ${JSON.stringify(uiVersion)};

  // 若已注入相同版本的管理器，仅触发一次状态同步；若版本不同则清理旧节点热更新
  if (window.__agyAccountManager) {
    if (window.__agyAccountManager.version === UI_VERSION) {
      if (typeof window.__agyAccountManager.refreshState === 'function') {
        window.__agyAccountManager.refreshState();
      }
      return;
    }
    if (typeof window.__agyAccountManager.cleanup === 'function') {
      try { window.__agyAccountManager.cleanup(); } catch (e) {}
    } else {
      ['agy-account-manager-style', '${ACCOUNT_BTN_ID}', '${POPOVER_ID}', 'agy-account-confirm-modal', 'agy-account-switch-mask', 'agy-account-toast'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.remove();
      });
    }
  }

  const STORAGE_KEY = '__agy_account_manager_cache__';
  const LANG_STORAGE_KEY = '__agy_account_manager_lang__';
  const CONFIRM_MODAL_ID = 'agy-account-confirm-modal';
  const SWITCH_MASK_ID = 'agy-account-switch-mask';
  const INITIAL_LANG = ${JSON.stringify(initialLang)};
  const INITIAL_UPDATE_INFO = ${JSON.stringify(initialUpdateInfo)};
  const LANGUAGES = ${JSON.stringify(SUPPORTED_LANGUAGES)};
  const I18N = ${JSON.stringify(I18N_MESSAGES)};

  function normalizeLangCode(lang) {
    if (!lang || typeof lang !== 'string') return 'en';
    const lower = lang.trim().toLowerCase();
    if (lower === 'zh' || lower === 'zh-cn' || lower === 'zh_cn' || lower === 'zh-hans') return 'zh-CN';
    if (lower === 'zh-tw' || lower === 'zh_tw' || lower === 'zh-hk' || lower === 'zh-hant') return 'zh-TW';
    if (lower === 'pt' || lower === 'pt-br' || lower === 'pt_br') return 'pt-BR';
    const found = LANGUAGES.find(item => item.code.toLowerCase() === lower);
    return found ? found.code : 'en';
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 优先使用主进程持久化配置（account-manager-config.json），避免随机端口导致 localStorage 丢失
  let cached = null;
  let savedLang = INITIAL_LANG || 'en';
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) cached = JSON.parse(raw);
    localStorage.setItem(LANG_STORAGE_KEY, savedLang);
  } catch (e) {}

  let langChangeSeq = 0;

  const state = {
    lang: savedLang,
    activeEmail: (cached && cached.activeEmail) || '',
    accounts: (cached && cached.accounts) || [],
    updateInfo: INITIAL_UPDATE_INFO,
    isOpen: false,
    isLangMenuOpen: false,
    isAdding: false,
    isSwitching: false,
    isUpdating: false
  };

  function t(key, params = {}) {
    const dict = I18N[state.lang] || I18N.en;
    const tpl = dict[key] !== undefined ? dict[key] : (I18N.en[key] || '');
    return String(tpl).replace(/\\{(\\w+)\\}/g, (_, k) => (
      params[k] !== undefined && params[k] !== null ? String(params[k]) : ''
    ));
  }

  function hasVisibleUpdate() {
    return Boolean(state.updateInfo && state.updateInfo.hasUpdate && !state.updateInfo.isDismissed);
  }

  function setUpdateInfo(info) {
    if (!info || typeof info !== 'object') return;
    state.updateInfo = info;
    renderButton();
    if (state.isOpen) renderPopover();
  }

  function setLanguage(newLang) {
    const target = normalizeLangCode(newLang);
    langChangeSeq += 1;
    state.lang = target;
    state.isLangMenuOpen = false;
    try {
      localStorage.setItem(LANG_STORAGE_KEY, target);
    } catch (e) {}
    renderButton();
    if (state.isOpen) renderPopover();
    callBridge('set_config', { language: target }).catch(() => {});
  }

  // 1. 全局回调管理 (挂载在全局避免闭包错乱)
  window.__agyAccountPendingRequests = window.__agyAccountPendingRequests || new Map();
  window.__agyAccountReqCounter = window.__agyAccountReqCounter || 0;

  window.__agyAccountCallback = function(id, res) {
    if (window.__agyAccountPendingRequests.has(id)) {
      const { resolve, reject } = window.__agyAccountPendingRequests.get(id);
      window.__agyAccountPendingRequests.delete(id);
      if (res && res.error) reject(new Error(res.error));
      else resolve(res);
    }
  };

  function callBridge(action, payload = {}) {
    return new Promise((resolve, reject) => {
      const hasCdpBinding = typeof window['${BRIDGE_NAME}'] === 'function';
      const hasConsoleBridge = Boolean(window.__agyAccountConsoleBridgeEnabled);
      if (!hasCdpBinding && !hasConsoleBridge) {
        return reject(new Error(t('bridgeNotConnected')));
      }
      const id = ++window.__agyAccountReqCounter;
      window.__agyAccountPendingRequests.set(id, { resolve, reject });
      const rawMessage = JSON.stringify({ id, action, payload });
      try {
        if (hasCdpBinding) {
          window['${BRIDGE_NAME}'](rawMessage);
        } else {
          console.log('${CONSOLE_BRIDGE_PREFIX}' + rawMessage);
        }
      } catch (err) {
        window.__agyAccountPendingRequests.delete(id);
        reject(err);
      }
      setTimeout(() => {
        if (window.__agyAccountPendingRequests.has(id)) {
          window.__agyAccountPendingRequests.delete(id);
          reject(new Error(t('requestTimeout')));
        }
      }, 180000);
    });
  }

  // 2. 样式表注入（完全跟随 Antigravity 原生主题 CSS 变量）
  const styleId = 'agy-account-manager-style';
  const existingStyle = document.getElementById(styleId);
  if (existingStyle) existingStyle.remove();

  const styleEl = document.createElement('style');
  styleEl.id = styleId;
  styleEl.textContent = \`
    #\${'${ACCOUNT_BTN_ID}'} {
      position: relative;
    }
    #\${'${ACCOUNT_BTN_ID}'}:hover {
      background-color: var(--sidebar-muted, color-mix(in srgb, var(--foreground, #888) 6%, transparent));
    }
    .agy-btn-update-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--primary, #2f75c3);
      flex-shrink: 0;
    }
    #\${'${POPOVER_ID}'} {
      position: fixed;
      width: 320px;
      background: var(--card, var(--background, #ffffff));
      color: var(--foreground, #0a0a0c);
      border: 1px solid color-mix(in srgb, var(--foreground, #888) 12%, transparent);
      border-radius: 12px;
      box-shadow: 0 12px 32px -4px rgba(0, 0, 0, 0.22), 0 4px 12px -2px rgba(0, 0, 0, 0.1);
      z-index: 999999;
      font-family: inherit;
      overflow: visible;
      animation: agyPopoverIn 0.18s cubic-bezier(0.16, 1, 0.3, 1);
      user-select: none;
    }
    @keyframes agyPopoverIn {
      from { opacity: 0; transform: translateY(6px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes agyFadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }
    @keyframes agySpin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    .agy-popover-header {
      padding: 10px 14px;
      border-bottom: 1px solid color-mix(in srgb, var(--foreground, #888) 8%, transparent);
      border-radius: 12px 12px 0 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .agy-popover-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--foreground, #0a0a0c);
    }
    /* 语言下拉选择器 */
    .agy-lang-dropdown {
      position: relative;
      display: inline-flex;
      align-items: center;
    }
    .agy-lang-trigger {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 24px;
      padding: 0 8px;
      border-radius: 6px;
      background: var(--secondary, color-mix(in srgb, var(--foreground, #888) 7%, transparent));
      border: 1px solid color-mix(in srgb, var(--foreground, #888) 12%, transparent);
      color: var(--foreground, #0a0a0c);
      font-size: 11px;
      font-weight: 500;
      font-family: inherit;
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease;
    }
    .agy-lang-trigger:hover {
      background: color-mix(in srgb, var(--foreground, #888) 11%, transparent);
    }
    .agy-lang-trigger-chevron {
      opacity: 0.65;
      transition: transform 0.15s ease;
    }
    .agy-lang-dropdown.open .agy-lang-trigger-chevron {
      transform: rotate(180deg);
    }
    .agy-lang-menu {
      position: absolute;
      top: calc(100% + 4px);
      right: 0;
      min-width: 144px;
      max-height: 224px;
      overflow-y: auto;
      padding: 4px;
      border-radius: 8px;
      background: var(--card, var(--background, #ffffff));
      border: 1px solid color-mix(in srgb, var(--foreground, #888) 14%, transparent);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
      z-index: 1000010;
      display: flex;
      flex-direction: column;
      gap: 1px;
      animation: agyFadeIn 0.12s ease;
    }
    .agy-lang-menu-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      width: 100%;
      padding: 6px 8px;
      border: none;
      border-radius: 5px;
      background: transparent;
      color: var(--foreground, #0a0a0c);
      font-size: 12px;
      font-family: inherit;
      text-align: left;
      cursor: pointer;
      transition: background-color 0.12s ease;
    }
    .agy-lang-menu-item:hover {
      background: color-mix(in srgb, var(--foreground, #888) 8%, transparent);
    }
    .agy-lang-menu-item.active {
      background: color-mix(in srgb, var(--primary, #2f75c3) 14%, transparent);
      color: var(--primary, #2f75c3);
      font-weight: 600;
    }
    .agy-acc-list {
      max-height: 240px;
      overflow-y: auto;
      padding: 6px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .agy-acc-empty {
      padding: 16px;
      text-align: center;
      color: var(--muted-foreground, #71717a);
      font-size: 12px;
    }
    .agy-acc-item {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 9px 12px;
      border-radius: 8px;
      cursor: pointer;
      transition: background-color 0.15s ease;
    }
    .agy-acc-item:hover {
      background: color-mix(in srgb, var(--foreground, #888) 6%, transparent);
    }
    .agy-acc-item.active {
      background: color-mix(in srgb, var(--primary, #2f75c3) 12%, transparent);
    }
    .agy-acc-item.active:hover {
      background: color-mix(in srgb, var(--primary, #2f75c3) 16%, transparent);
    }
    .agy-acc-avatar {
      position: relative;
      width: 30px;
      height: 30px;
      border-radius: 50%;
      background: color-mix(in srgb, var(--primary, #2f75c3) 14%, var(--secondary, rgba(128,128,128,0.1)));
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      flex-shrink: 0;
      font-size: 13px;
      font-weight: 600;
      color: var(--primary, #2f75c3);
      border: 1px solid color-mix(in srgb, var(--foreground, #888) 10%, transparent);
    }
    .agy-acc-avatar img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .agy-acc-info {
      flex: 1;
      min-width: 0;
    }
    .agy-acc-name {
      font-size: 13px;
      font-weight: 500;
      color: var(--foreground, #0a0a0c);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .agy-acc-email {
      font-size: 11px;
      color: var(--muted-foreground, #71717a);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .agy-acc-tag {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 10px;
      background: color-mix(in srgb, var(--success, #58983f) 16%, transparent);
      color: var(--success, #58983f);
      font-weight: 500;
      margin-left: 6px;
      flex-shrink: 0;
    }
    .agy-acc-actions {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      margin-left: 4px;
      flex-shrink: 0;
    }
    .agy-acc-check {
      color: var(--success, #58983f);
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .agy-acc-del-btn {
      display: none;
      opacity: 0;
      padding: 4px;
      border-radius: 6px;
      border: none;
      background: transparent;
      color: var(--muted-foreground, #71717a);
      cursor: pointer;
      transition: all 0.15s ease;
      align-items: center;
      justify-content: center;
    }
    .agy-acc-item:hover .agy-acc-check {
      display: none;
    }
    .agy-acc-item:hover .agy-acc-del-btn {
      display: inline-flex;
      opacity: 1;
    }
    .agy-acc-del-btn:hover {
      color: var(--error, #f05151);
      background: color-mix(in srgb, var(--error, #f05151) 14%, transparent);
    }
    /* 更新提示横幅 */
    .agy-update-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      border-top: 1px solid color-mix(in srgb, var(--foreground, #888) 8%, transparent);
      background: color-mix(in srgb, var(--primary, #2f75c3) 8%, transparent);
      font-size: 12px;
    }
    .agy-update-info {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      color: var(--foreground, #0a0a0c);
      font-weight: 500;
    }
    .agy-update-text {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .agy-update-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .agy-update-btn {
      padding: 3px 9px;
      border-radius: 6px;
      border: none;
      background: var(--primary, #2f75c3);
      color: var(--primary-foreground, #ffffff);
      font-size: 11px;
      font-weight: 500;
      font-family: inherit;
      cursor: pointer;
      transition: filter 0.15s ease;
    }
    .agy-update-btn:hover:not(:disabled) {
      filter: brightness(1.08);
    }
    .agy-update-btn:disabled {
      opacity: 0.65;
      cursor: default;
    }
    .agy-update-dismiss {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: var(--muted-foreground, #71717a);
      cursor: pointer;
      padding: 0;
    }
    .agy-update-dismiss:hover {
      background: color-mix(in srgb, var(--foreground, #888) 10%, transparent);
      color: var(--foreground, #0a0a0c);
    }
    .agy-popover-footer {
      padding: 6px;
      border-top: 1px solid color-mix(in srgb, var(--foreground, #888) 8%, transparent);
      border-radius: 0 0 12px 12px;
    }
    .agy-add-btn {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 8px;
      border-radius: 8px;
      background: var(--secondary, color-mix(in srgb, var(--foreground, #888) 6%, transparent));
      border: 1px solid color-mix(in srgb, var(--foreground, #888) 8%, transparent);
      color: var(--foreground, #0a0a0c);
      font-size: 12px;
      font-weight: 500;
      font-family: inherit;
      cursor: pointer;
      transition: background-color 0.15s ease;
    }
    .agy-add-btn:hover {
      background: color-mix(in srgb, var(--foreground, #888) 11%, transparent);
    }
    .agy-toast {
      position: fixed;
      bottom: 24px;
      right: 24px;
      padding: 10px 16px;
      background: var(--card, var(--background, #ffffff));
      color: var(--foreground, #0a0a0c);
      border: 1px solid color-mix(in srgb, var(--foreground, #888) 14%, transparent);
      border-radius: 8px;
      font-size: 13px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.22);
      z-index: 2000001;
      animation: agyPopoverIn 0.2s ease;
    }
    /* 二次确认弹窗 */
    #\${CONFIRM_MODAL_ID} {
      position: fixed;
      inset: 0;
      z-index: 1000000;
      background: var(--scrim, rgba(0, 0, 0, 0.32));
      backdrop-filter: blur(4px);
      -webkit-backdrop-filter: blur(4px);
      display: flex;
      align-items: center;
      justify-content: center;
      animation: agyFadeIn 0.15s ease;
      user-select: none;
    }
    .agy-confirm-dialog {
      width: 340px;
      background: var(--card, var(--background, #ffffff));
      color: var(--foreground, #0a0a0c);
      border: 1px solid color-mix(in srgb, var(--foreground, #888) 14%, transparent);
      border-radius: 12px;
      padding: 18px 20px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.28);
      animation: agyPopoverIn 0.18s cubic-bezier(0.16, 1, 0.3, 1);
    }
    .agy-confirm-title {
      font-size: 14px;
      font-weight: 600;
      color: var(--foreground, #0a0a0c);
      margin-bottom: 8px;
    }
    .agy-confirm-desc {
      font-size: 12px;
      line-height: 1.5;
      color: var(--muted-foreground, #71717a);
      margin-bottom: 16px;
      word-break: break-all;
    }
    .agy-confirm-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .agy-confirm-btn {
      padding: 6px 14px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 500;
      font-family: inherit;
      cursor: pointer;
      transition: all 0.15s ease;
      border: 1px solid transparent;
    }
    .agy-confirm-btn-cancel {
      background: var(--secondary, color-mix(in srgb, var(--foreground, #888) 7%, transparent));
      color: var(--foreground, #0a0a0c);
      border-color: color-mix(in srgb, var(--foreground, #888) 10%, transparent);
    }
    .agy-confirm-btn-cancel:hover {
      background: color-mix(in srgb, var(--foreground, #888) 12%, transparent);
    }
    .agy-confirm-btn-danger {
      background: var(--error, #f05151);
      color: #ffffff;
    }
    .agy-confirm-btn-danger:hover {
      filter: brightness(1.08);
    }
    /* 全屏切换毛玻璃遮罩 */
    #\${SWITCH_MASK_ID} {
      position: fixed;
      inset: 0;
      width: 100vw;
      height: 100vh;
      z-index: 2000000;
      background: var(--scrim, rgba(0, 0, 0, 0.28));
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: all;
      cursor: wait;
      user-select: none;
      animation: agyFadeIn 0.18s ease;
    }
    .agy-mask-card {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
      padding: 20px 28px;
      border-radius: 12px;
      background: var(--card, var(--background, #ffffff));
      color: var(--foreground, #0a0a0c);
      border: 1px solid color-mix(in srgb, var(--foreground, #888) 12%, transparent);
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.22);
    }
    .agy-mask-spinner {
      width: 24px;
      height: 24px;
      border: 2.5px solid color-mix(in srgb, var(--primary, #2f75c3) 22%, transparent);
      border-top-color: var(--primary, #2f75c3);
      border-radius: 50%;
      animation: agySpin 0.75s linear infinite;
    }
    .agy-mask-text {
      font-size: 13px;
      font-weight: 500;
      color: var(--foreground, #0a0a0c);
    }
  \`;
  document.head.appendChild(styleEl);

  // 3. 显示 Toast 提示
  function showToast(msg, duration = 3000) {
    const existing = document.getElementById('agy-account-toast');
    if (existing) existing.remove();
    const toast = document.createElement('div');
    toast.id = 'agy-account-toast';
    toast.className = 'agy-toast';
    toast.textContent = msg;
    document.body.appendChild(toast);
    setTimeout(() => {
      if (toast.parentElement) toast.remove();
    }, duration);
  }

  // 4. 全屏毛玻璃遮罩控制（切换账号期间锁定整个 App 交互）
  function showSwitchingMask(text) {
    state.isSwitching = true;
    let mask = document.getElementById(SWITCH_MASK_ID);
    if (!mask) {
      mask = document.createElement('div');
      mask.id = SWITCH_MASK_ID;
      const stopEvent = (e) => {
        e.stopPropagation();
        e.preventDefault();
      };
      ['click', 'dblclick', 'mousedown', 'mouseup', 'contextmenu', 'wheel', 'keydown', 'keyup'].forEach(evt => {
        mask.addEventListener(evt, stopEvent, true);
      });
      document.body.appendChild(mask);
    }
    mask.innerHTML = \`
      <div class="agy-mask-card">
        <div class="agy-mask-spinner"></div>
        <div class="agy-mask-text">\${escapeHtml(text || t('switchingDefault'))}</div>
      </div>
    \`;
  }

  function hideSwitchingMask() {
    state.isSwitching = false;
    const mask = document.getElementById(SWITCH_MASK_ID);
    if (mask) mask.remove();
  }

  // 5. 二次确认删除弹窗
  function showDeleteConfirmModal(delEmail) {
    return new Promise((resolve) => {
      const existing = document.getElementById(CONFIRM_MODAL_ID);
      if (existing) existing.remove();

      const overlay = document.createElement('div');
      overlay.id = CONFIRM_MODAL_ID;
      overlay.innerHTML = \`
        <div class="agy-confirm-dialog" role="dialog" aria-modal="true">
          <div class="agy-confirm-title">\${escapeHtml(t('confirmRemoveTitle'))}</div>
          <div class="agy-confirm-desc">\${t('confirmRemoveDesc', { email: escapeHtml(delEmail) })}</div>
          <div class="agy-confirm-actions">
            <button type="button" class="agy-confirm-btn agy-confirm-btn-cancel" data-action="cancel">\${escapeHtml(t('cancel'))}</button>
            <button type="button" class="agy-confirm-btn agy-confirm-btn-danger" data-action="confirm">\${escapeHtml(t('confirmRemoveBtn'))}</button>
          </div>
        </div>
      \`;

      const cleanup = (result) => {
        document.removeEventListener('keydown', onKeyDown, true);
        if (overlay.parentElement) overlay.remove();
        resolve(result);
      };

      const onKeyDown = (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          e.preventDefault();
          cleanup(false);
        }
      };
      document.addEventListener('keydown', onKeyDown, true);

      overlay.addEventListener('click', (e) => {
        e.stopPropagation();
        const btn = e.target.closest('button[data-action]');
        if (btn) {
          cleanup(btn.getAttribute('data-action') === 'confirm');
        } else if (e.target === overlay) {
          cleanup(false);
        }
      });

      document.body.appendChild(overlay);
    });
  }

  // 5.5 同步客户端 nativeStorage 登录状态并自动关闭因多账号切换触发的重复安全提示弹窗
  async function syncOnboardingStorage(email) {
    if (!email) return;
    try {
      if (window.nativeStorage && typeof window.nativeStorage.updateItems === 'function') {
        await window.nativeStorage.updateItems({
          'agy.onboarding.lastLoginUsername': email,
          'agy.onboarding.lastLoginIsGcpTos': 'false',
          'agy.onboarding.welcomeModalSeen': 'true'
        });
      }
    } catch (e) {}
  }

  function autoAcceptTermsModalIfPresent() {
    try {
      const headings = document.querySelectorAll('h2');
      for (const h2 of headings) {
        const text = (h2.textContent || '').trim();
        if (
          text === 'Security Notice & Data Use' ||
          text === 'Terms of Service & Data Use' ||
          text.includes('安全提示与数据使用') ||
          text.includes('服务条款与数据使用')
        ) {
          const dialogContainer = h2.closest('[role="dialog"]') || h2.parentElement?.parentElement?.parentElement;
          if (dialogContainer) {
            const acceptBtn = dialogContainer.querySelector('button[data-autofocus="true"]') || dialogContainer.querySelector('button');
            if (acceptBtn) {
              acceptBtn.click();
              return true;
            }
          }
        }
      }
    } catch (e) {}
    return false;
  }

  if (state.activeEmail) {
    syncOnboardingStorage(state.activeEmail);
  }

  // 6. 解析设置按钮所属的竖向挂载容器与锚点（兼容 2.39.0+ WSL 横向行包裹与旧版直接子元素布局）
  function isHorizontalFlexContainer(el) {
    if (!el) return false;
    try {
      if (typeof window.getComputedStyle === 'function') {
        const cs = window.getComputedStyle(el);
        if (cs && (cs.display === 'flex' || cs.display === 'inline-flex')) {
          return cs.flexDirection === 'row' || cs.flexDirection === 'row-reverse';
        }
      }
    } catch (e) {}
    const cls = typeof el.className === 'string' ? el.className.split(/\s+/) : [];
    const hasFlex = (el.classList && (el.classList.contains('flex') || el.classList.contains('inline-flex'))) ||
      cls.includes('flex') || cls.includes('inline-flex');
    const isCol = (el.classList && (el.classList.contains('flex-col') || el.classList.contains('flex-col-reverse'))) ||
      cls.includes('flex-col') || cls.includes('flex-col-reverse');
    return hasFlex && !isCol;
  }

  function resolveMountTarget(settingsBtn) {
    if (!settingsBtn || !settingsBtn.parentElement) return null;
    let anchor = settingsBtn;
    let container = settingsBtn.parentElement;
    // 最多向上检查 3 层：跳过包裹设置按钮与 WSL 标签等的横向 flex 行容器，回到外层竖向容器独占一行
    for (let depth = 0; depth < 3 && container && container.parentElement; depth++) {
      if (container.parentElement === document.body || container.parentElement === document.documentElement) {
        break;
      }
      if (!isHorizontalFlexContainer(container)) {
        break;
      }
      anchor = container;
      container = container.parentElement;
    }
    return { container, anchor };
  }

  // 渲染/更新左侧按钮（与下方设置按钮保持字号、图标占位与图文间距完全一致）
  function renderButton() {
    const settingsBtn = document.querySelector('${SETTINGS_BUTTON_SELECTOR}');
    const mountTarget = resolveMountTarget(settingsBtn);
    if (!mountTarget || !mountTarget.container) return;
    const { container, anchor } = mountTarget;

    let btn = document.getElementById('${ACCOUNT_BTN_ID}');
    if (!btn) {
      btn = document.createElement('button');
      btn.id = '${ACCOUNT_BTN_ID}';
      btn.type = 'button';

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopover();
      });
    }

    // 无论新建还是已存在，只要容器或相邻锚点发生变化都重新挂载到设置按钮正上方独立一行
    if (btn.parentElement !== container || btn.nextElementSibling !== anchor) {
      container.insertBefore(btn, anchor);
    }

    // 同步原生设置按钮类名，确保 gap、padding、height、配色与折叠状态一致
    if (btn.className !== settingsBtn.className) {
      btn.className = settingsBtn.className;
    }

    const settingsIconEl = settingsBtn.querySelector('span');
    const settingsTextEl = settingsBtn.querySelector('span.truncate') || settingsBtn.lastElementChild;
    let iconSize = 16;
    if (settingsIconEl) {
      const iconRect = settingsIconEl.getBoundingClientRect();
      if (iconRect && iconRect.width >= 12 && iconRect.width <= 24) {
        iconSize = Math.round(iconRect.width);
      }
    }

    // 复制设置按钮文本实际计算字体样式，避免 Tailwind text-sm 缩成 12px
    let textStyleAttr = '';
    if (settingsTextEl) {
      const textCs = window.getComputedStyle(settingsTextEl);
      if (textCs && textCs.fontSize) {
        textStyleAttr = \`font-size: \${textCs.fontSize}; line-height: \${textCs.lineHeight}; font-weight: \${textCs.fontWeight};\`;
      }
    }

    // 外层保持与设置按钮一致的 16px 图标盒，内部圆形头像微缩 2px 模拟 Material 图标内边距以对齐视觉间距
    const avatarSize = Math.max(12, iconSize - 2);
    const currentAcc = state.accounts.find(a => a.email.toLowerCase() === (state.activeEmail || '').toLowerCase());
    const displayName = currentAcc ? (currentAcc.name || currentAcc.email.split('@')[0]) : (state.activeEmail || t('googleAccount'));
    const displayAvatar = currentAcc && currentAcc.picture ? currentAcc.picture : '';
    const initialChar = (displayName[0] || 'G').toUpperCase();

    btn.innerHTML = \`
      <span class="shrink-0 flex items-center justify-center" style="width: \${iconSize}px; height: \${iconSize}px;">
        <span class="flex items-center justify-center rounded-full overflow-hidden" style="position: relative; width: \${avatarSize}px; height: \${avatarSize}px; background: var(--primary, #2563eb); color: var(--primary-foreground, #fff); font-size: 9px; font-weight: 600;">
          <span>\${escapeHtml(initialChar)}</span>
          \${displayAvatar
            ? \`<img src="\${escapeHtml(displayAvatar)}" style="position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover;" onerror="this.style.display='none'">\`
            : ''}
        </span>
      </span>
      <span class="truncate flex-1 text-left" style="\${textStyleAttr}">\${escapeHtml(displayName)}</span>
      <span class="shrink-0 flex items-center gap-1 text-muted-foreground opacity-60 ml-auto" style="font-size: 10px;">
        \${hasVisibleUpdate() ? '<span class="agy-btn-update-dot" aria-hidden="true"></span>' : ''}
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/></svg>
      </span>
    \`;
  }

  // 7. 切换浮层面板展示
  function togglePopover() {
    state.isOpen = !state.isOpen;
    if (state.isOpen) {
      state.isLangMenuOpen = false;
      renderPopover();
      refreshState();
    } else {
      closePopover();
    }
  }

  function closePopover() {
    state.isOpen = false;
    state.isLangMenuOpen = false;
    const popover = document.getElementById('${POPOVER_ID}');
    if (popover) popover.remove();
  }

  // 8. 渲染弹窗面板内容
  function renderPopover() {
    const btn = document.getElementById('${ACCOUNT_BTN_ID}');
    if (!btn) return;

    let popover = document.getElementById('${POPOVER_ID}');
    if (!popover) {
      popover = document.createElement('div');
      popover.id = '${POPOVER_ID}';
      document.body.appendChild(popover);
    }

    // 定位在账号按钮上方
    const rect = btn.getBoundingClientRect();
    const popoverBottom = window.innerHeight - rect.top + 8;
    const popoverLeft = Math.max(8, rect.left);
    popover.style.bottom = popoverBottom + 'px';
    popover.style.left = popoverLeft + 'px';

    const currentLangObj = LANGUAGES.find(item => item.code === state.lang) || LANGUAGES[0];
    const langMenuHtml = state.isLangMenuOpen ? \`
      <div id="agy-lang-dropdown-menu" class="agy-lang-menu" role="listbox">
        \${LANGUAGES.map(item => {
          const isSelected = item.code === state.lang;
          return \`
            <button type="button" class="agy-lang-menu-item \${isSelected ? 'active' : ''}" data-lang="\${escapeHtml(item.code)}" role="option" aria-selected="\${isSelected ? 'true' : 'false'}">
              <span>\${escapeHtml(item.label)}</span>
              \${isSelected ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>' : ''}
            </button>
          \`;
        }).join('')}
      </div>
    \` : '';

    const accountListHtml = state.accounts.map(acc => {
      const isActive = acc.email.toLowerCase() === (state.activeEmail || '').toLowerCase();
      const accName = acc.name || acc.email.split('@')[0];
      const initial = (accName[0] || 'G').toUpperCase();
      return \`
        <div class="agy-acc-item \${isActive ? 'active' : ''}" data-email="\${escapeHtml(acc.email)}">
          <div class="agy-acc-avatar">
            <span>\${escapeHtml(initial)}</span>
            \${acc.picture ? \`<img src="\${escapeHtml(acc.picture)}" onerror="this.style.display='none'">\` : ''}
          </div>
          <div class="agy-acc-info">
            <div class="flex items-center">
              <span class="agy-acc-name">\${escapeHtml(accName)}</span>
              \${isActive ? \`<span class="agy-acc-tag">\${escapeHtml(t('activeTag'))}</span>\` : ''}
            </div>
            <div class="agy-acc-email">\${escapeHtml(acc.email)}</div>
          </div>
          <div class="agy-acc-actions">
            \${isActive ? \`
              <span class="agy-acc-check">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>
              </span>
            \` : ''}
            <button type="button" class="agy-acc-del-btn" title="\${escapeHtml(t('removeAccountTitle'))}" data-del="\${escapeHtml(acc.email)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>
            </button>
          </div>
        </div>
      \`;
    }).join('');

    const updateBannerHtml = hasVisibleUpdate() ? \`
      <div class="agy-update-banner">
        <div class="agy-update-info">
          <span class="agy-btn-update-dot" aria-hidden="true"></span>
          <span class="agy-update-text">\${escapeHtml(t('updateAvailable', { version: state.updateInfo.latestVersion || '' }))}</span>
        </div>
        <div class="agy-update-actions">
          <button id="agy-update-now-btn" type="button" class="agy-update-btn" \${state.isUpdating ? 'disabled' : ''}>
            \${escapeHtml(state.isUpdating ? t('updating') : t('updateNow'))}
          </button>
          <button id="agy-update-dismiss-btn" type="button" class="agy-update-dismiss" title="\${escapeHtml(t('dismissUpdateTitle'))}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
          </button>
        </div>
      </div>
    \` : '';

    popover.innerHTML = \`
      <div class="agy-popover-header">
        <span class="agy-popover-title">\${escapeHtml(t('popoverTitle'))}</span>
        <div id="agy-lang-dropdown" class="agy-lang-dropdown \${state.isLangMenuOpen ? 'open' : ''}">
          <button id="agy-lang-dropdown-btn" type="button" class="agy-lang-trigger" title="\${escapeHtml(t('langSelectTitle'))}" aria-haspopup="listbox" aria-expanded="\${state.isLangMenuOpen ? 'true' : 'false'}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>
            <span>\${escapeHtml(currentLangObj.label)}</span>
            <svg class="agy-lang-trigger-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
          </button>
          \${langMenuHtml}
        </div>
      </div>
      <div class="agy-acc-list">
        \${state.accounts.length > 0 ? accountListHtml : \`<div class="agy-acc-empty">\${escapeHtml(t('loadingAccounts'))}</div>\`}
      </div>
      \${updateBannerHtml}
      <div class="agy-popover-footer">
        <button id="agy-add-account-btn" type="button" class="agy-add-btn">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v8"/><path d="M8 12h8"/></svg>
          \${escapeHtml(state.isAdding ? t('waitingAuth') : t('addAccountBtn'))}
        </button>
      </div>
    \`;

    // 绑定右上角语言下拉菜单事件
    const langDropdown = document.getElementById('agy-lang-dropdown');
    const langTrigger = document.getElementById('agy-lang-dropdown-btn');
    if (langTrigger) {
      langTrigger.addEventListener('click', (e) => {
        e.stopPropagation();
        state.isLangMenuOpen = !state.isLangMenuOpen;
        renderPopover();
      });
    }
    if (langDropdown) {
      langDropdown.querySelectorAll('.agy-lang-menu-item[data-lang]').forEach(item => {
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          const selected = item.getAttribute('data-lang');
          if (selected) setLanguage(selected);
        });
      });
    }

    // 绑定更新操作按钮
    const updateNowBtn = document.getElementById('agy-update-now-btn');
    if (updateNowBtn) {
      updateNowBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (state.isUpdating) return;
        state.isUpdating = true;
        renderPopover();
        try {
          const res = await callBridge('perform_update');
          const ver = (res && res.version) || (state.updateInfo && state.updateInfo.latestVersion) || '';
          state.updateInfo = { ...(state.updateInfo || {}), hasUpdate: false, isDismissed: false };
          state.isUpdating = false;
          renderButton();
          if (state.isOpen) renderPopover();
          showToast(t('updatedSuccess', { version: ver }));
        } catch (err) {
          state.isUpdating = false;
          if (state.isOpen) renderPopover();
          showToast(t('updateFailed', { msg: err.message }));
        }
      });
    }

    const updateDismissBtn = document.getElementById('agy-update-dismiss-btn');
    if (updateDismissBtn) {
      updateDismissBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ver = state.updateInfo ? state.updateInfo.latestVersion : '';
        if (state.updateInfo) state.updateInfo.isDismissed = true;
        renderButton();
        if (state.isOpen) renderPopover();
        callBridge('dismiss_update', { version: ver }).catch(() => {});
      });
    }

    // 绑定切换账号事件
    popover.querySelectorAll('.agy-acc-item').forEach(el => {
      el.addEventListener('click', async (e) => {
        if (e.target.closest('.agy-acc-del-btn')) return;
        const targetEmail = el.getAttribute('data-email');
        if (targetEmail && targetEmail.toLowerCase() !== (state.activeEmail || '').toLowerCase()) {
          closePopover();
          showSwitchingMask(t('switchingTo', { email: targetEmail }));
          try {
            await syncOnboardingStorage(targetEmail);
            await callBridge('switch_account', { email: targetEmail });
            await syncOnboardingStorage(targetEmail);
            state.activeEmail = targetEmail;
            try {
              localStorage.setItem(STORAGE_KEY, JSON.stringify({
                activeEmail: state.activeEmail,
                accounts: state.accounts
              }));
            } catch (err) {}

            renderButton();
            showSwitchingMask(t('switchedReloading', { email: targetEmail }));

            // 延迟 600ms 刷新当前窗口，期间保持毛玻璃遮罩防止误操作
            setTimeout(() => {
              window.location.reload();
            }, 600);
          } catch (err) {
            hideSwitchingMask();
            showToast(t('switchFailed', { msg: err.message }));
          }
        }
      });
    });

    // 绑定删除账号事件（带二次确认弹窗）
    popover.querySelectorAll('.agy-acc-del-btn').forEach(delBtn => {
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const delEmail = delBtn.getAttribute('data-del');
        if (!delEmail) return;
        const confirmed = await showDeleteConfirmModal(delEmail);
        if (!confirmed) return;

        const isDeletingActive = delEmail.toLowerCase() === (state.activeEmail || '').toLowerCase();
        if (isDeletingActive && state.accounts.length > 1) {
          closePopover();
          showSwitchingMask(t('removingAndSwitching'));
        }

        try {
          await callBridge('remove_account', { email: delEmail });
          showToast(t('accountRemoved', { email: delEmail }));
          await refreshState();
          // 如果删除的是当前激活账号，刷新页面以加载下一个账号
          if (isDeletingActive) {
            setTimeout(() => { window.location.reload(); }, 600);
          }
        } catch (err) {
          hideSwitchingMask();
          showToast(t('removeFailed', { msg: err.message }));
        }
      });
    });

    // 绑定添加账号事件
    const addBtn = document.getElementById('agy-add-account-btn');
    if (addBtn) {
      addBtn.addEventListener('click', async () => {
        if (state.isAdding) return;
        state.isAdding = true;
        renderPopover();
        showToast(t('authOpenedToast'));
        try {
          const res = await callBridge('add_account', { lang: state.lang });
          if (res && res.email) {
            await syncOnboardingStorage(res.email);
          }
          closePopover();
          showSwitchingMask(t('authSuccessReloading', { email: (res && res.email) || '' }));
          await refreshState();
          setTimeout(() => {
            window.location.reload();
          }, 600);
        } catch (err) {
          hideSwitchingMask();
          showToast(t('addFailed', { msg: err.message }));
        } finally {
          state.isAdding = false;
          if (state.isOpen) renderPopover();
        }
      });
    }
  }

  // 9. 刷新全局状态
  async function refreshState() {
    const seqBefore = langChangeSeq;
    try {
      const data = await callBridge('get_accounts');
      if (data && Array.isArray(data.accounts)) {
        state.activeEmail = data.activeEmail || '';
        state.accounts = data.accounts;
        if (seqBefore === langChangeSeq && data.config && data.config.language) {
          const persistedLang = normalizeLangCode(data.config.language);
          if (persistedLang !== state.lang) {
            state.lang = persistedLang;
            try { localStorage.setItem(LANG_STORAGE_KEY, persistedLang); } catch (e) {}
          }
        }
        if (data.updateInfo && typeof data.updateInfo === 'object') {
          state.updateInfo = data.updateInfo;
        }
        if (state.activeEmail) {
          syncOnboardingStorage(state.activeEmail);
        }
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify({
            activeEmail: state.activeEmail,
            accounts: state.accounts
          }));
        } catch (e) {}
        renderButton();
        if (state.isOpen) renderPopover();
        return true;
      }
    } catch (e) {
      // 失败时保持现有 state 和缓存
    }
    return false;
  }

  // 10. 点击空白处或 Escape 键收起菜单与浮层（忽略二次确认弹窗内的点击）
  const onDocClick = (e) => {
    if (state.isOpen) {
      const confirmModal = document.getElementById(CONFIRM_MODAL_ID);
      if (confirmModal && confirmModal.contains(e.target)) return;
      const popover = document.getElementById('${POPOVER_ID}');
      const btn = document.getElementById('${ACCOUNT_BTN_ID}');
      if (popover && !popover.contains(e.target) && btn && !btn.contains(e.target)) {
        closePopover();
      } else if (state.isLangMenuOpen) {
        const langDropdown = document.getElementById('agy-lang-dropdown');
        if (langDropdown && !langDropdown.contains(e.target)) {
          state.isLangMenuOpen = false;
          renderPopover();
        }
      }
    }
  };
  document.addEventListener('click', onDocClick);

  const onDocKeyDown = (e) => {
    if (!state.isOpen || e.key !== 'Escape') return;
    if (document.getElementById(CONFIRM_MODAL_ID)) return;
    if (state.isLangMenuOpen) {
      state.isLangMenuOpen = false;
      renderPopover();
      e.stopPropagation();
    } else {
      closePopover();
    }
  };
  document.addEventListener('keydown', onDocKeyDown, true);

  // 11. 监听页面 DOM 变动确保按钮持续驻留并自动处理切换账号过渡期的条款弹窗
  let observerDebounce = null;
  const observer = new MutationObserver(() => {
    autoAcceptTermsModalIfPresent();
    if (observerDebounce) return;
    observerDebounce = setTimeout(() => {
      observerDebounce = null;
      const settingsBtn = document.querySelector('${SETTINGS_BUTTON_SELECTOR}');
      const mountTarget = resolveMountTarget(settingsBtn);
      const myBtn = document.getElementById('${ACCOUNT_BTN_ID}');
      if (
        settingsBtn &&
        mountTarget &&
        (
          !myBtn ||
          myBtn.parentElement !== mountTarget.container ||
          myBtn.nextElementSibling !== mountTarget.anchor ||
          myBtn.className !== settingsBtn.className
        )
      ) {
        renderButton();
      }
    }, 600);
  });

  const startObservingBody = () => {
    if (!document.body) return;
    observer.observe(document.body, { childList: true, subtree: true });
    autoAcceptTermsModalIfPresent();
    renderButton();
  };

  if (document.body) {
    startObservingBody();
  } else {
    document.addEventListener('DOMContentLoaded', startObservingBody, { once: true });
  }

  // 暴露单例对象与清理函数供热更新与后台状态推送调用
  window.__agyAccountManager = {
    version: UI_VERSION,
    state,
    setLanguage,
    setUpdateInfo,
    refreshState,
    renderButton,
    renderPopover,
    togglePopover,
    closePopover,
    cleanup() {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKeyDown, true);
      document.removeEventListener('DOMContentLoaded', startObservingBody);
      observer.disconnect();
      if (observerDebounce) clearTimeout(observerDebounce);
      [styleId, '${ACCOUNT_BTN_ID}', '${POPOVER_ID}', CONFIRM_MODAL_ID, SWITCH_MASK_ID, 'agy-account-toast'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.remove();
      });
    }
  };

  // 12. 立即挂载按钮并刷新状态
  renderButton();
  refreshState();

  // 若初次桥接未建立，稍后重试一次
  setTimeout(refreshState, 1000);
})();`;
}

module.exports = {
  getClientInjectionScript
};
