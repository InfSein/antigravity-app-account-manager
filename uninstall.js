/**
 * Antigravity 账号管理插件一键卸载脚本
 * 1. 终止后台常驻服务
 * 2. 若当前存在 CDP 调试端口则从运行界面中移除注入的 DOM 元素
 * 3. 仅从 app.asar 中剥离本插件启动挂钩（保留其它插件如 zh-cn-ui 的补丁）
 * 4. 清理插件目录 ~/.gemini/config/plugins/antigravity-account-manager
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawn } = require('child_process');
const { CdpInjector } = require('./src/cdp_injector');
const { ACCOUNT_BTN_ID, POPOVER_ID, DAEMON_PID_FILE } = require('./src/constants');
const { uninstallBootHook, resolveSystemNodeExe } = require('./src/boot_hook_installer');

const TARGET_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-account-manager');

async function uninstall() {
  console.log('=== 开始卸载 Antigravity 账号管理插件 ===');

  // 1. 停止常驻后台服务与可能存在的 ASAR 监视进程
  for (const pidFile of [DAEMON_PID_FILE, path.join(os.tmpdir(), 'agy_account_manager_asar_watcher.pid')]) {
    if (fs.existsSync(pidFile)) {
      try {
        const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 'SIGTERM'); } catch {}
        }
        fs.unlinkSync(pidFile);
      } catch {}
    }
  }
  if (process.platform === 'win32') {
    try {
      execSync('powershell "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like \'*account-manager*main.mjs*\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"', {
        stdio: 'ignore',
        windowsHide: true
      });
    } catch {}
  }
  console.log('✓ 已停止后台常驻服务');

  // 2. 若存在 CDP 调试端口，尝试从当前界面即时移除 DOM
  try {
    const injector = new CdpInjector();
    if (injector.readDevToolsPort()) {
      await injector.connectAndInject();
      await injector.evaluate(`
        try {
          if (window.__agyAccountManager && typeof window.__agyAccountManager.cleanup === 'function') {
            window.__agyAccountManager.cleanup();
          }
          ['${ACCOUNT_BTN_ID}', '${POPOVER_ID}', 'agy-account-manager-style', 'agy-account-confirm-modal', 'agy-account-switch-mask', 'agy-account-toast'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.remove();
          });
          window.__agyAccountManager = null;
        } catch(e) {}
      `);
      console.log('✓ 已从当前 Antigravity 窗口中移除账号按钮');
    }
    injector.stop();
  } catch {}

  // 3. 仅移除本插件写入 app.asar 的启动挂钩（保留其它插件补丁）
  try {
    const unhookRes = uninstallBootHook();
    if (unhookRes.status === 'uninstalled') {
      console.log('✓ 已从 app.asar 中移除账号管理启动挂钩');
    } else {
      console.log(`✓ app.asar 挂钩检查完成 (${unhookRes.status})`);
    }
  } catch (err) {
    if (err && err.code === 'ASAR_LOCKED_BY_APP') {
      console.warn('! Antigravity 正在运行并占用 app.asar，启动挂钩清理未完成；请在关闭 Antigravity 后运行或重装官方包。');
    } else {
      console.warn('! 清理 app.asar 启动挂钩异常:', err.message);
    }
  }

  // 4. 清理插件安装目录
  if (fs.existsSync(TARGET_DIR)) {
    const isRunningInsideTarget = path.resolve(__dirname).startsWith(path.resolve(TARGET_DIR));
    try {
      fs.rmSync(TARGET_DIR, { recursive: true, force: true });
      console.log('✓ 插件目录已成功移除');
    } catch (e) {
      if (isRunningInsideTarget) {
        const nodeExe = resolveSystemNodeExe() || process.execPath;
        const cleanupCode = `const fs=require('fs');setTimeout(()=>{try{fs.rmSync(${JSON.stringify(TARGET_DIR)},{recursive:true,force:true});}catch(_){}process.exit(0);},500);`;
        const child = spawn(nodeExe, ['-e', cleanupCode], {
          cwd: os.tmpdir(),
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        child.unref();
        console.log('✓ 已调度退出后自动清理插件目录');
      } else {
        console.error('移除插件目录失败:', e.message);
      }
    }
  }

  console.log('=== 卸载完成 ===');
  process.exit(0);
}

uninstall();
