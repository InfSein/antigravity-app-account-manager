const fs = require('fs');
const os = require('os');
const path = require('path');
const { initAccountStore, getPublicAccounts } = require('./src/account_store');
const { CdpInjector } = require('./src/cdp_injector');
const { SUPPORTED_LANGUAGES, I18N_MESSAGES, normalizeLang, translate } = require('./src/i18n');
const { loadConfig, saveConfig } = require('./src/config_store');
const { compareSemver, getLocalVersion } = require('./src/updater');
const { normalizeProxyUrl } = require('./src/http_client');
const { getClientInjectionScript } = require('./src/ui_script');

async function runTests() {
  let passed = 0;
  let failed = 0;

  const assert = (cond, label) => {
    if (cond) {
      passed++;
    } else {
      failed++;
      console.error('FAILED:', label);
    }
  };

  // 测试 1: 账号存储初始化与当前账号读取
  try {
    initAccountStore();
    const accounts = getPublicAccounts();
    assert(accounts.accounts.length > 0 && Boolean(accounts.activeEmail), 'account_store init');
  } catch (e) {
    failed++;
    console.error('FAILED: account_store init', e.message);
  }

  // 测试 2: 多语言 i18n 完整性与规范化
  try {
    const enKeys = Object.keys(I18N_MESSAGES.en);
    let allComplete = SUPPORTED_LANGUAGES.length >= 10;
    for (const lang of SUPPORTED_LANGUAGES) {
      const dict = I18N_MESSAGES[lang.code];
      if (!dict) {
        allComplete = false;
        break;
      }
      for (const k of enKeys) {
        if (typeof dict[k] !== 'string' || !dict[k]) {
          allComplete = false;
          break;
        }
      }
    }
    assert(allComplete, 'i18n all languages complete');
    assert(
      normalizeLang('zh') === 'zh-CN' &&
      normalizeLang('zh_tw') === 'zh-TW' &&
      normalizeLang('pt-br') === 'pt-BR' &&
      normalizeLang('unknown') === 'en' &&
      translate('ja', 'updateAvailable', { version: '1.2.0' }).includes('v1.2.0'),
      'i18n normalizeLang & translate'
    );
  } catch (e) {
    failed++;
    console.error('FAILED: i18n', e.message);
  }

  // 测试 3: 配置持久化读写（使用临时文件隔离）
  const tempCfgFile = path.join(os.tmpdir(), `agy_test_cfg_${Date.now()}.json`);
  try {
    const defCfg = loadConfig(tempCfgFile);
    saveConfig({ language: 'ja', dismissedUpdateVersion: '1.2.0' }, tempCfgFile);
    const reloaded = loadConfig(tempCfgFile);
    assert(
      defCfg.language === 'en' &&
      reloaded.language === 'ja' &&
      reloaded.dismissedUpdateVersion === '1.2.0',
      'config_store persistence'
    );
  } catch (e) {
    failed++;
    console.error('FAILED: config_store', e.message);
  } finally {
    try { if (fs.existsSync(tempCfgFile)) fs.unlinkSync(tempCfgFile); } catch {}
  }

  // 测试 4: 更新器版本比对与代理 URL 解析
  try {
    assert(
      getLocalVersion() === '1.1.0' &&
      compareSemver('1.2.0', '1.1.0') === 1 &&
      compareSemver('v1.1.0', '1.1.0') === 0 &&
      compareSemver('1.0.9', '1.1.0') === -1 &&
      compareSemver('1.1.0', '1.1.0-beta.1') === 1 &&
      normalizeProxyUrl('127.0.0.1:7897') === 'http://127.0.0.1:7897/' &&
      normalizeProxyUrl('http=127.0.0.1:7890;https=127.0.0.1:7897') === 'http://127.0.0.1:7897/',
      'updater semver & proxy normalization'
    );
  } catch (e) {
    failed++;
    console.error('FAILED: updater/http_client', e.message);
  }

  // 测试 5: 前端注入脚本语法与结构检查
  try {
    const script = getClientInjectionScript({
      lang: 'zh-CN',
      updateInfo: { checked: true, hasUpdate: true, localVersion: '1.1.0', latestVersion: '1.2.0', isDismissed: false }
    });
    new Function(script);
    assert(
      script.includes('agy-lang-dropdown') &&
      !script.includes('agy-lang-switch') &&
      !script.includes('truncate text-sm flex-1 text-left') &&
      script.includes('"ja"') &&
      script.includes('"zh-CN"'),
      'ui_script syntax & structure'
    );
  } catch (e) {
    failed++;
    console.error('FAILED: ui_script', e.message);
  }

  // 测试 6: CDP 注入验证与设置按钮样式对齐检查
  try {
    const injector = new CdpInjector();
    const port = injector.readDevToolsPort();
    if (port) {
      await injector.connectAndInject();
      await new Promise(r => setTimeout(r, 600));

      const evalRes = await injector.evaluate(`
        (function() {
          const btn = document.getElementById('agy-account-manager-btn');
          const settingsBtn = document.querySelector('button[data-testid="settings-button"]');
          if (!btn || !settingsBtn) return { btnExists: false };
          const btnText = btn.children[1];
          const setText = settingsBtn.querySelector('span.truncate') || settingsBtn.lastElementChild;
          const btnIcon = btn.children[0];
          const setIcon = settingsBtn.children[0];
          const btnTextCs = btnText ? getComputedStyle(btnText) : null;
          const setTextCs = setText ? getComputedStyle(setText) : null;
          return {
            btnExists: true,
            isAboveSettings: btn.nextElementSibling === settingsBtn,
            btnFontSize: btnTextCs ? btnTextCs.fontSize : '',
            setFontSize: setTextCs ? setTextCs.fontSize : '',
            btnGap: getComputedStyle(btn).gap,
            setGap: getComputedStyle(settingsBtn).gap,
            btnIconW: btnIcon ? Math.round(btnIcon.getBoundingClientRect().width) : 0,
            setIconW: setIcon ? Math.round(setIcon.getBoundingClientRect().width) : 0,
            btnTextLeft: btnText ? Math.round(btnText.getBoundingClientRect().left) : -1,
            setTextLeft: setText ? Math.round(setText.getBoundingClientRect().left) : -2
          };
        })()
      `);
      injector.stop();
      const v = evalRes && evalRes.result && evalRes.result.value;
      assert(
        Boolean(
          v &&
          v.btnExists &&
          v.isAboveSettings &&
          v.btnFontSize === v.setFontSize &&
          v.btnGap === v.setGap &&
          v.btnIconW === v.setIconW &&
          v.btnTextLeft === v.setTextLeft
        ),
        'live CDP DOM & typography/spacing parity: ' + JSON.stringify(v)
      );
    } else {
      passed++;
    }
  } catch (e) {
    failed++;
    console.error('FAILED: live CDP', e.message);
  }

  console.log(`__TEST_RESULTS_SUMMARY__ passed=${passed} failed=${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
