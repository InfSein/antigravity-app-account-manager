const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { initAccountStore, getPublicAccounts } = require('./src/account_store');
const { CdpInjector } = require('./src/cdp_injector');
const { SUPPORTED_LANGUAGES, I18N_MESSAGES, normalizeLang, translate } = require('./src/i18n');
const { loadConfig, saveConfig } = require('./src/config_store');
const { compareSemver, getLocalVersion } = require('./src/updater');
const { normalizeProxyUrl } = require('./src/http_client');
const { getClientInjectionScript } = require('./src/ui_script');
const {
  ASAR_HOOK_MARKER,
  CONSOLE_BRIDGE_PREFIX
} = require('./src/constants');
const {
  buildAsarHeaderBuffer,
  parseAsar,
  computeIntegrity,
  isBootHookInstalled,
  isBootHookUpToDate,
  installBootHook,
  uninstallBootHook
} = require('./src/boot_hook_installer');
const {
  isAllowedHubUrl,
  isEligibleHubWebContents,
  extractConsoleBridgePayload
} = require('./src/main_boot_hook');
const { AccountBridgeService } = require('./src/bridge_handler');

/**
 * 构建临时测试用 ASAR v4 缓冲区
 */
function createSyntheticAsar(mainJsContent) {
  const pkgBuf = Buffer.from('{"name":"antigravity","version":"2.33.0"}', 'utf8');
  const otherBuf = Buffer.from('exports.ok=true;\n', 'utf8');
  const mainBuf = Buffer.from(mainJsContent, 'utf8');

  const headerObj = {
    files: {
      'package.json': {
        size: pkgBuf.length,
        offset: '0',
        integrity: computeIntegrity(pkgBuf)
      },
      dist: {
        files: {
          'main.js': {
            size: mainBuf.length,
            offset: String(pkgBuf.length),
            integrity: computeIntegrity(mainBuf)
          },
          'other.js': {
            size: otherBuf.length,
            offset: String(pkgBuf.length + mainBuf.length),
            integrity: computeIntegrity(otherBuf)
          }
        }
      }
    }
  };
  const headerBuf = buildAsarHeaderBuffer(JSON.stringify(headerObj));
  return Buffer.concat([headerBuf, pkgBuf, mainBuf, otherBuf]);
}

function readMainJsFromAsar(asarPath) {
  const buf = fs.readFileSync(asarPath);
  const { dataOffset, header } = parseAsar(buf);
  const entry = header.files.dist.files['main.js'];
  return buf.toString('utf8', dataOffset + Number(entry.offset), dataOffset + Number(entry.offset) + Number(entry.size));
}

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
      getLocalVersion() === '1.1.1' &&
      compareSemver('1.2.0', '1.1.1') === 1 &&
      compareSemver('v1.1.1', '1.1.1') === 0 &&
      compareSemver('1.1.0', '1.1.1') === -1 &&
      compareSemver('1.1.1', '1.1.1-beta.1') === 1 &&
      normalizeProxyUrl('127.0.0.1:7897') === 'http://127.0.0.1:7897/' &&
      normalizeProxyUrl('http=127.0.0.1:7890;https=127.0.0.1:7897') === 'http://127.0.0.1:7897/',
      'updater semver & proxy normalization'
    );
  } catch (e) {
    failed++;
    console.error('FAILED: updater/http_client', e.message);
  }

  // 测试 5: 前端注入脚本语法、结构及控制台桥接支持检查
  try {
    const script = getClientInjectionScript({
      lang: 'zh-CN',
      updateInfo: { checked: true, hasUpdate: true, localVersion: '1.1.1', latestVersion: '1.2.0', isDismissed: false }
    });
    new Function(script);
    assert(
      script.includes('agy-lang-dropdown') &&
      !script.includes('agy-lang-switch') &&
      !script.includes('truncate text-sm flex-1 text-left') &&
      script.includes('__agyAccountConsoleBridgeEnabled') &&
      script.includes(CONSOLE_BRIDGE_PREFIX) &&
      script.includes('"ja"') &&
      script.includes('"zh-CN"'),
      'ui_script syntax & dual-bridge structure'
    );
  } catch (e) {
    failed++;
    console.error('FAILED: ui_script', e.message);
  }

  // 测试 6: ASAR 启动挂钩安装、幂等性、与 zh-cn-ui 共存及无损卸载（隔离临时文件）
  const tempAsarClean = path.join(os.tmpdir(), `agy_test_clean_${Date.now()}.asar`);
  const tempAsarCoexist = path.join(os.tmpdir(), `agy_test_coexist_${Date.now()}.asar`);
  try {
    const origMain = '"use strict";\nconsole.log("official");\n';
    fs.writeFileSync(tempAsarClean, createSyntheticAsar(origMain));

    const hookScript = path.resolve(__dirname, 'src', 'main_boot_hook.js');
    const r1 = installBootHook({ asarPath: tempAsarClean, hookScriptPath: hookScript, force: true });
    const sizeAfterFirst = fs.statSync(tempAsarClean).size;
    const r2 = installBootHook({ asarPath: tempAsarClean, hookScriptPath: hookScript, force: false });
    const r3 = installBootHook({ asarPath: tempAsarClean, hookScriptPath: hookScript, force: true });
    const sizeAfterThird = fs.statSync(tempAsarClean).size;

    assert(
      r1.ok && r1.status === 'patched' &&
      r2.ok && r2.status === 'already-patched' &&
      r3.ok && sizeAfterFirst === sizeAfterThird &&
      isBootHookInstalled(tempAsarClean) &&
      isBootHookUpToDate(tempAsarClean, hookScript),
      'boot_hook clean install & idempotency'
    );

    const u1 = uninstallBootHook({ asarPath: tempAsarClean });
    const restoredMain = readMainJsFromAsar(tempAsarClean);
    assert(
      u1.ok && u1.status === 'uninstalled' &&
      !isBootHookInstalled(tempAsarClean) &&
      restoredMain === origMain,
      'boot_hook clean uninstall restores original main.js'
    );

    // 模拟已被 zh-cn-ui 打过补丁的 ASAR，验证共存与只剥离本插件挂钩
    const zhCnFirstLine = '/*__AGY_ZH_CN_BOOT_HOOK__*/try{console.log("zh");}catch(_){}\n';
    const zhPatchedMain = zhCnFirstLine + origMain;
    fs.writeFileSync(tempAsarCoexist, createSyntheticAsar(zhPatchedMain));

    const c1 = installBootHook({ asarPath: tempAsarCoexist, hookScriptPath: hookScript, force: true });
    const coexistMain = readMainJsFromAsar(tempAsarCoexist);
    const coexistLines = coexistMain.split('\n');
    assert(
      c1.ok && c1.status === 'patched' &&
      coexistLines[0].startsWith('/*__AGY_ZH_CN_BOOT_HOOK__*/') &&
      coexistLines[1].startsWith(ASAR_HOOK_MARKER) &&
      isBootHookInstalled(tempAsarCoexist),
      'boot_hook coexists cleanly on line 2 after zh-cn-ui'
    );

    const cu1 = uninstallBootHook({ asarPath: tempAsarCoexist });
    const coexistRestored = readMainJsFromAsar(tempAsarCoexist);
    assert(
      cu1.ok && cu1.status === 'uninstalled' &&
      coexistRestored === zhPatchedMain &&
      !coexistRestored.includes(ASAR_HOOK_MARKER),
      'boot_hook uninstall preserves zh-cn-ui hook'
    );
  } catch (e) {
    failed++;
    console.error('FAILED: boot_hook_installer', e.message);
  } finally {
    try { if (fs.existsSync(tempAsarClean)) fs.unlinkSync(tempAsarClean); } catch {}
    try { if (fs.existsSync(tempAsarCoexist)) fs.unlinkSync(tempAsarCoexist); } catch {}
  }

  // 测试 7: main_boot_hook URL/WebContents 过滤、console-message 跨版本解析及公共桥接调用
  try {
    const defaultSess = { id: 'default' };
    const guestSess = { id: 'persist:hub-browser-1' };

    assert(
      isAllowedHubUrl('https://127.0.0.1:57522/') &&
      isAllowedHubUrl('http://localhost:3000/app') &&
      !isAllowedHubUrl('https://google.com') &&
      !isAllowedHubUrl('devtools://devtools/bundled/inspector.html') &&
      !isAllowedHubUrl('about:blank') &&
      !isAllowedHubUrl('data:text/html,hi'),
      'main_boot_hook isAllowedHubUrl'
    );

    assert(
      isEligibleHubWebContents({ getType: () => 'window', session: defaultSess, getURL: () => 'https://127.0.0.1:57522/' }, defaultSess) &&
      !isEligibleHubWebContents({ getType: () => 'webview', session: defaultSess, getURL: () => 'https://127.0.0.1:57522/' }, defaultSess) &&
      !isEligibleHubWebContents({ getType: () => 'window', session: guestSess, getURL: () => 'http://127.0.0.1:3000/' }, defaultSess),
      'main_boot_hook isEligibleHubWebContents'
    );

    const payloadV35 = extractConsoleBridgePayload([{ message: `${CONSOLE_BRIDGE_PREFIX}{"id":1,"action":"get_accounts"}` }]);
    const payloadLegacy = extractConsoleBridgePayload([{}, 1, `${CONSOLE_BRIDGE_PREFIX}{"id":2,"action":"get_accounts"}`]);
    const payloadIgnore = extractConsoleBridgePayload([{ message: 'normal console log' }]);
    assert(
      payloadV35 === '{"id":1,"action":"get_accounts"}' &&
      payloadLegacy === '{"id":2,"action":"get_accounts"}' &&
      payloadIgnore === null,
      'main_boot_hook extractConsoleBridgePayload'
    );

    const bridge = new AccountBridgeService({ logger: () => {} });
    let capturedCb = null;
    await bridge.handleBridgeCall('{"id":7,"action":"get_accounts","payload":{}}', {
      sendCallback: async (id, payloadJson) => {
        capturedCb = { id, data: JSON.parse(payloadJson) };
      }
    });
    assert(
      Boolean(capturedCb && capturedCb.id === 7 && Array.isArray(capturedCb.data.accounts) && capturedCb.data.config),
      'bridge_handler get_accounts callback'
    );

    // 验证 ui_script 在无 window.__agyAccountBridge 时可通过控制台桥接正确发送请求并接收回调
    const consoleLogs = [];
    const fakeEl = () => ({
      id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      style: {},
      children: [],
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      appendChild() {},
      remove() {}
    });
    const timers = [];
    const sandbox = {
      window: { __agyAccountConsoleBridgeEnabled: true },
      document: {
        head: { appendChild() {} },
        body: { appendChild() {} },
        getElementById() { return null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        createElement: fakeEl,
        addEventListener() {},
        removeEventListener() {}
      },
      MutationObserver: class { observe() {} disconnect() {} },
      console: { log: (m) => consoleLogs.push(String(m)) },
      setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.push(t); return t; },
      clearTimeout
    };
    sandbox.window.window = sandbox.window;
    const uiCode = getClientInjectionScript({ lang: 'en' });
    vm.runInNewContext(uiCode, sandbox);
    const consoleReq = consoleLogs.find((m) => m.startsWith(CONSOLE_BRIDGE_PREFIX));
    let e2eBridgeOk = false;
    if (consoleReq) {
      const payload = extractConsoleBridgePayload([{ message: consoleReq }]);
      await bridge.handleBridgeCall(payload, {
        sendCallback: async (id, resJson) => {
          sandbox.window.__agyAccountCallback(id, JSON.parse(resJson));
        }
      });
      await new Promise((r) => setTimeout(r, 20));
      e2eBridgeOk = Array.isArray(sandbox.window.__agyAccountManager?.state?.accounts) &&
        sandbox.window.__agyAccountManager.state.accounts.length > 0;
    }
    timers.forEach((t) => clearTimeout(t));
    assert(e2eBridgeOk, 'ui_script <-> bridge_handler console-bridge E2E');
  } catch (e) {
    failed++;
    console.error('FAILED: main_boot_hook & bridge_handler', e.message);
  }

  // 测试 8: CDP 注入验证与设置按钮样式对齐检查（若当前未开启调试端口则平稳跳过）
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
      injector.stop();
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
