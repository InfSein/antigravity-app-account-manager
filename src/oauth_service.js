/**
 * Google OAuth 登录授权与 Token 刷新模块 (带深度调试日志与代理自适应)
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_AUTH_URL,
  GOOGLE_TOKEN_URL,
  GOOGLE_USERINFO_URL,
  GOOGLE_SCOPES,
  AGY_CONFIG_DIR
} = require('./constants');
const { detectSystemProxy, requestUrl } = require('./http_client');
const { normalizeLang, translate, getHtmlLang } = require('./i18n');

const DEBUG_LOG_FILE = path.join(AGY_CONFIG_DIR, 'oauth_debug.log');

function debugLog(...args) {
  const line = `[${new Date().toISOString()}] ${args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')}\n`;
  try {
    if (!fs.existsSync(AGY_CONFIG_DIR)) {
      fs.mkdirSync(AGY_CONFIG_DIR, { recursive: true });
    }
    fs.appendFileSync(DEBUG_LOG_FILE, line, 'utf8');
  } catch {}
  console.log(...args);
}

/**
 * 发起支持系统代理的 HTTPS 文本请求
 */
async function requestHttps(targetUrl, options = {}) {
  debugLog('requestHttps start:', { targetUrl, method: options.method || 'GET' });
  const res = await requestUrl(targetUrl, {
    method: options.method || 'GET',
    headers: options.headers || {},
    body: options.body || null,
    timeoutMs: options.timeoutMs || 15000,
    fallbackToDirect: true,
    logger: (msg) => debugLog(msg)
  });
  const data = res.bodyBuffer.toString('utf8');
  debugLog('requestHttps response:', res.statusCode);
  return { statusCode: res.statusCode, data };
}

/**
 * 刷新 Access Token
 */
async function refreshAccessToken(refreshToken) {
  if (!refreshToken) {
    throw new Error('缺少 refresh_token，无法刷新访问凭据');
  }

  const bodyParams = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    client_secret: GOOGLE_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  });

  const res = await requestHttps(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: bodyParams.toString()
  });

  if (res.statusCode !== 200) {
    throw new Error(`Token 刷新失败 (HTTP ${res.statusCode}): ${res.data}`);
  }

  const parsed = JSON.parse(res.data);
  return {
    access_token: parsed.access_token,
    token_type: parsed.token_type || 'Bearer',
    expires_in: parsed.expires_in || 3599,
    expiry: new Date(Date.now() + (parsed.expires_in || 3599) * 1000).toISOString(),
    id_token: parsed.id_token || '',
    refresh_token: parsed.refresh_token || refreshToken // 若未返回新 refresh_token 则保持原有的
  };
}

/**
 * 根据授权 Code 换取 Tokens
 */
async function exchangeCodeForTokens(code, redirectUri, codeVerifier) {
  const bodyParams = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    client_secret: GOOGLE_CLIENT_SECRET,
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code'
  });

  debugLog('exchangeCodeForTokens params:', {
    client_id: GOOGLE_CLIENT_ID,
    code: code.slice(0, 10) + '...',
    code_verifier: codeVerifier.slice(0, 10) + '...',
    redirect_uri: redirectUri
  });

  const res = await requestHttps(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: bodyParams.toString()
  });

  if (res.statusCode !== 200) {
    throw new Error(`Code 换取 Token 失败 (HTTP ${res.statusCode}): ${res.data}`);
  }

  const parsed = JSON.parse(res.data);
  return {
    access_token: parsed.access_token,
    refresh_token: parsed.refresh_token,
    token_type: parsed.token_type || 'Bearer',
    expires_in: parsed.expires_in || 3599,
    expiry: new Date(Date.now() + (parsed.expires_in || 3599) * 1000).toISOString(),
    id_token: parsed.id_token || ''
  };
}

/**
 * 获取 Google 账号用户信息
 */
async function fetchGoogleUserInfo(accessToken) {
  const res = await requestHttps(GOOGLE_USERINFO_URL, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${accessToken}`
    }
  });

  if (res.statusCode !== 200) {
    throw new Error(`获取用户信息失败 (HTTP ${res.statusCode}): ${res.data}`);
  }

  return JSON.parse(res.data);
}

/**
 * 通过系统代理拉取远程头像并转为本地 Base64 Data URL，避免渲染进程无法直连 Google 头像服务器
 */
async function fetchAvatarAsDataUrl(targetUrl) {
  if (!targetUrl || typeof targetUrl !== 'string') return '';
  if (targetUrl.startsWith('data:')) return targetUrl;
  if (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://')) return '';

  try {
    const res = await requestUrl(targetUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeoutMs: 6000,
      fallbackToDirect: true
    });
    if (res.statusCode !== 200 || !res.bodyBuffer || res.bodyBuffer.length === 0) {
      return '';
    }
    const contentType = res.headers['content-type'] || 'image/jpeg';
    const mime = String(contentType).split(';')[0].trim();
    return `data:${mime};base64,${res.bodyBuffer.toString('base64')}`;
  } catch {
    return '';
  }
}

/**
 * 打开系统默认浏览器
 */
function openInBrowser(url) {
  debugLog('openInBrowser:', url);
  const startCmd = process.platform === 'win32'
    ? `start "" "${url}"`
    : process.platform === 'darwin'
      ? `open "${url}"`
      : `xdg-open "${url}"`;
  exec(startCmd, (err) => {
    if (err) debugLog('openInBrowser error:', err.message);
  });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 生成授权成功后展示的友好页面 HTML（支持所有已配置语言）
 */
function getSuccessHtml(email, lang = 'en') {
  const normalized = normalizeLang(lang);
  const htmlLang = getHtmlLang(normalized);
  const title = translate(normalized, 'oauthPageTitle');
  const heading = translate(normalized, 'oauthHeading');
  const sub = translate(normalized, 'oauthSub');
  const desc = translate(normalized, 'oauthDesc');
  const safeEmail = escapeHtml(email);

  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="UTF-8">
  <title>${title}</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: #0d1117;
      color: #c9d1d9;
      display: flex;
      align-items: center;
      justify-content: center;
      height: 100vh;
      margin: 0;
    }
    .card {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 16px;
      padding: 40px;
      text-align: center;
      max-width: 440px;
      box-shadow: 0 10px 30px rgba(0,0,0,0.5);
    }
    .icon {
      width: 64px;
      height: 64px;
      margin: 0 auto 20px;
      background: #238636;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      color: white;
      font-size: 32px;
    }
    h2 { margin: 0 0 12px; color: #58a6ff; }
    p { margin: 8px 0; color: #8b949e; line-height: 1.6; }
    .email { color: #f0f6fc; font-weight: 600; background: #21262d; padding: 4px 12px; border-radius: 6px; display: inline-block; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">✓</div>
    <h2>${heading}</h2>
    <p>${sub}</p>
    <p><span class="email">${safeEmail}</span></p>
    <p style="margin-top: 24px;">${desc}</p>
  </div>
</body>
</html>`;
}

/**
 * 启动完整的 Google OAuth 网页授权流程
 */
function startOAuthFlow(lang = 'en') {
  const normalizedLang = normalizeLang(lang);
  return new Promise((resolve, reject) => {
    debugLog('startOAuthFlow called');
    const state = crypto.randomBytes(16).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    let settled = false;
    let timeoutId = null;

    const server = http.createServer(async (req, res) => {
      debugLog('OAuth callback server received request:', req.url);
      try {
        const reqUrl = new URL(req.url, 'http://127.0.0.1');
        if (!reqUrl.pathname.startsWith('/callback')) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }

        const code = reqUrl.searchParams.get('code');
        const returnedState = reqUrl.searchParams.get('state');

        if (!code || returnedState !== state) {
          debugLog('Invalid callback params:', { code: !!code, returnedState, state });
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(translate(normalizedLang, 'oauthInvalidParams'));
          cleanup(new Error(translate(normalizedLang, 'oauthStateFailed')));
          return;
        }

        const port = server.address().port;
        const redirectUri = `http://127.0.0.1:${port}/callback`;

        debugLog('Exchanging code for tokens...');
        const tokens = await exchangeCodeForTokens(code, redirectUri, codeVerifier);
        debugLog('Tokens obtained successfully, fetching user info...');
        const userInfo = await fetchGoogleUserInfo(tokens.access_token);
        debugLog('User info obtained:', userInfo.email, userInfo.name);

        if (userInfo.picture && userInfo.picture.startsWith('http')) {
          const avatarDataUrl = await fetchAvatarAsDataUrl(userInfo.picture);
          if (avatarDataUrl) {
            userInfo.picture = avatarDataUrl;
          }
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(getSuccessHtml(userInfo.email, normalizedLang));

        cleanup(null, { tokens, userInfo });
      } catch (err) {
        debugLog('startOAuthFlow callback processing error:', err.stack || err.message);
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(translate(normalizedLang, 'oauthProcessError', { msg: err.message }));
        cleanup(err);
      }
    });

    function cleanup(err, result) {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      try {
        server.close();
      } catch {}

      if (err) reject(err);
      else resolve(result);
    }

    timeoutId = setTimeout(() => {
      cleanup(new Error(translate(normalizedLang, 'oauthTimeout')));
    }, 180000);

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr.port;
      const redirectUri = `http://127.0.0.1:${port}/callback`;

      debugLog('OAuth loopback server listening on port:', port);

      const authUrlParams = new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: GOOGLE_SCOPES.join(' '),
        access_type: 'offline',
        prompt: 'select_account consent',
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256'
      });

      const fullAuthUrl = `${GOOGLE_AUTH_URL}?${authUrlParams.toString()}`;
      openInBrowser(fullAuthUrl);
    });

    server.on('error', (err) => {
      debugLog('OAuth server error:', err.message);
      cleanup(err);
    });
  });
}

module.exports = {
  detectSystemProxy,
  refreshAccessToken,
  fetchGoogleUserInfo,
  fetchAvatarAsDataUrl,
  startOAuthFlow
};
