/**
 * 会话启动钩子 (SessionStart Hook)
 * 在会话启动时触发：
 * 1. 检测并自动修复 Electron app.asar 启动挂钩（防止 Antigravity 版本更新覆盖后失效）
 * 2. 初始化账号存储并在存在 CDP 调试端口时执行界面热注入
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { initAccountStore } = require('../src/account_store');
const { CdpInjector } = require('../src/cdp_injector');
const {
  isBootHookInstalled,
  installBootHook,
  scheduleOneShotAsarPatch
} = require('../src/boot_hook_installer');

const THROTTLE_FILE = path.join(os.tmpdir(), 'agy_account_manager_session_hook.ts');

function shouldThrottle() {
  try {
    const now = Date.now();
    if (fs.existsSync(THROTTLE_FILE)) {
      const last = parseInt(fs.readFileSync(THROTTLE_FILE, 'utf8'), 10) || 0;
      if (now - last < 2500) return true;
    }
    fs.writeFileSync(THROTTLE_FILE, String(now), 'utf8');
  } catch {}
  return false;
}

if (!shouldThrottle()) {
  try {
    initAccountStore();
  } catch {}

  const hookScriptPath = path.resolve(__dirname, '..', 'src', 'main_boot_hook.js');
  try {
    if (!isBootHookInstalled()) {
      installBootHook({ hookScriptPath, force: false });
    }
  } catch (err) {
    if (err && err.code === 'ASAR_LOCKED_BY_APP') {
      scheduleOneShotAsarPatch({ waitForUnpatched: false, hookScriptPath });
    }
  }

  const injector = new CdpInjector();
  if (injector.readDevToolsPort()) {
    injector.connectAndInject().then(() => {
      setTimeout(() => {
        injector.stop();
        process.exit(0);
      }, 1500);
    }).catch(() => {
      injector.stop();
      process.exit(0);
    });
  } else {
    injector.stop();
    process.exit(0);
  }
} else {
  process.exit(0);
}
