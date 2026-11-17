/**
 * 插件配置持久化模块
 * 将用户语言偏好与更新检查状态保存在 ~/.gemini/antigravity/account-manager-config.json，
 * 解决 Antigravity 每次重启随机端口导致 localStorage 丢失的问题
 */
const fs = require('fs');
const path = require('path');
const { CONFIG_FILE, AGY_CONFIG_DIR } = require('./constants');
const { normalizeLang } = require('./i18n');

const DEFAULT_CONFIG = {
  language: 'en',
  dismissedUpdateVersion: '',
  lastUpdateCheckAt: ''
};

/**
 * 确保配置所在目录存在
 */
function ensureConfigDir(filePath) {
  const dir = path.dirname(filePath || CONFIG_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * 读取插件配置（文件不存在或解析异常时安全回退默认值）
 */
function loadConfig(filePath = CONFIG_FILE) {
  ensureConfigDir(filePath);
  if (!fs.existsSync(filePath)) {
    return { ...DEFAULT_CONFIG };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw);
    return {
      language: normalizeLang(parsed.language || DEFAULT_CONFIG.language),
      dismissedUpdateVersion: typeof parsed.dismissedUpdateVersion === 'string' ? parsed.dismissedUpdateVersion : '',
      lastUpdateCheckAt: typeof parsed.lastUpdateCheckAt === 'string' ? parsed.lastUpdateCheckAt : ''
    };
  } catch (err) {
    console.error('[AccountManager] 读取插件配置失败:', err.message);
    return { ...DEFAULT_CONFIG };
  }
}

/**
 * 合并并原子写入插件配置
 */
function saveConfig(partial = {}, filePath = CONFIG_FILE) {
  ensureConfigDir(filePath);
  const current = loadConfig(filePath);
  const next = {
    ...current,
    ...(partial && typeof partial === 'object' ? partial : {})
  };
  next.language = normalizeLang(next.language);
  next.dismissedUpdateVersion = typeof next.dismissedUpdateVersion === 'string' ? next.dismissedUpdateVersion : '';
  next.lastUpdateCheckAt = typeof next.lastUpdateCheckAt === 'string' ? next.lastUpdateCheckAt : '';

  const jsonStr = JSON.stringify(next, null, 2);
  const tempFile = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tempFile, jsonStr, { encoding: 'utf8', mode: 0o600 });
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      fs.renameSync(tempFile, filePath);
    } catch {
      fs.writeFileSync(filePath, jsonStr, { encoding: 'utf8', mode: 0o600 });
      try { fs.unlinkSync(tempFile); } catch {}
    }
  } catch (err) {
    console.error('[AccountManager] 保存插件配置失败:', err.message);
    fs.writeFileSync(filePath, jsonStr, { encoding: 'utf8', mode: 0o600 });
  }
  return next;
}

module.exports = {
  DEFAULT_CONFIG,
  loadConfig,
  saveConfig
};
