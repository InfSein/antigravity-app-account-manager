/**
 * 代理自适应 HTTP/HTTPS 请求公共模块
 * 统一封装系统代理探测、HTTP CONNECT 隧道、重定向跟踪与超时控制，
 * 供 Google OAuth 服务、头像下载与插件更新检查复用
 */
const http = require('http');
const https = require('https');
const tls = require('tls');
const { execSync } = require('child_process');

/**
 * 解析代理地址文本（兼容 host:port、URL 及 Windows 分协议格式）
 */
function normalizeProxyUrl(rawProxy) {
  if (!rawProxy || typeof rawProxy !== 'string') return null;
  let value = rawProxy.trim();
  if (!value) return null;

  // Windows 注册表可能存储 "http=127.0.0.1:7897;https=127.0.0.1:7897"
  if (value.includes('=') && !value.includes('://')) {
    const parts = value.split(';');
    const httpsEntry = parts.find((p) => p.trim().toLowerCase().startsWith('https='));
    const httpEntry = parts.find((p) => p.trim().toLowerCase().startsWith('http='));
    const chosen = httpsEntry || httpEntry;
    if (!chosen) return null;
    value = chosen.split('=').slice(1).join('=').trim();
  }

  if (/^socks/i.test(value)) return null;
  if (!value.startsWith('http://') && !value.startsWith('https://')) {
    value = `http://${value}`;
  }

  try {
    const parsed = new URL(value);
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * 探测环境变量或 Windows 注册表中的系统 HTTP 代理配置
 */
function detectSystemProxy() {
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy;
  const normalizedEnv = normalizeProxyUrl(envProxy);
  if (normalizedEnv) return normalizedEnv;

  if (process.platform === 'win32') {
    try {
      const out = execSync(
        'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"',
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
          windowsHide: true
        }
      );
      const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
      // 仅当系统代理处于开启状态（或未显式关闭）时使用 ProxyServer
      if (enableMatch && parseInt(enableMatch[1], 16) === 0) {
        return null;
      }
      const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/);
      if (serverMatch && serverMatch[1]) {
        return normalizeProxyUrl(serverMatch[1]);
      }
    } catch {}
  }

  return null;
}

/**
 * 发起支持系统代理 CONNECT 隧道、重定向跟踪与超时控制的 HTTP(S) 请求
 * @returns {Promise<{statusCode: number, headers: Object, bodyBuffer: Buffer}>}
 */
function requestUrl(targetUrl, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = 15000,
    redirectsLeft = 5,
    fallbackToDirect = true,
    logger = null
  } = options;

  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch (err) {
      return reject(err);
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const port = parsedUrl.port ? parseInt(parsedUrl.port, 10) : (isHttps ? 443 : 80);
    const reqPath = parsedUrl.pathname + parsedUrl.search;
    const bodyBuf = body ? (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')) : null;
    const reqHeaders = {
      Host: parsedUrl.host,
      ...headers
    };
    if (bodyBuf && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
      reqHeaders['Content-Length'] = bodyBuf.length;
    }

    let settled = false;
    let activeReq = null;
    let activeTunnel = null;
    const timer = setTimeout(() => {
      if (activeReq) {
        try { activeReq.destroy(); } catch {}
      }
      if (activeTunnel) {
        try { activeTunnel.destroy(); } catch {}
      }
      finish(new Error(`请求超时 (${timeoutMs}ms): ${parsedUrl.hostname}`));
    }, timeoutMs);

    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(result);
    }

    function handleResponse(res) {
      if (
        res.statusCode >= 300 &&
        res.statusCode < 400 &&
        res.headers &&
        res.headers.location &&
        method.toUpperCase() === 'GET'
      ) {
        if (redirectsLeft <= 0) {
          res.resume();
          return finish(new Error('HTTP 重定向次数过多'));
        }
        const nextUrl = new URL(res.headers.location, targetUrl).toString();
        res.resume();
        settled = true;
        clearTimeout(timer);
        requestUrl(nextUrl, {
          ...options,
          redirectsLeft: redirectsLeft - 1
        }).then(resolve, reject);
        return;
      }

      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        finish(null, {
          statusCode: res.statusCode,
          headers: res.headers || {},
          bodyBuffer: Buffer.concat(chunks)
        });
      });
      res.on('error', (err) => finish(err));
    }

    function sendRequest(customSocket) {
      const mod = isHttps ? https : http;
      const reqOpts = {
        hostname: parsedUrl.hostname,
        port,
        path: reqPath,
        method,
        headers: reqHeaders
      };
      if (customSocket) {
        reqOpts.createConnection = () => customSocket;
      }
      const req = mod.request(reqOpts, handleResponse);
      activeReq = req;
      req.on('error', (err) => {
        if (logger) logger(`HTTP request error (${targetUrl}): ${err.message}`);
        finish(err);
      });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    }

    const proxy = detectSystemProxy();
    if (!proxy) {
      return sendRequest(null);
    }

    try {
      const p = new URL(proxy);
      const proxyPort = p.port ? parseInt(p.port, 10) : 80;

      // 普通 HTTP 请求通过代理完整 URL 发送；HTTPS 通过 CONNECT 建立 TLS 隧道
      if (!isHttps) {
        const proxyReq = http.request({
          hostname: p.hostname,
          port: proxyPort,
          path: targetUrl,
          method,
          headers: reqHeaders
        }, handleResponse);
        activeReq = proxyReq;
        proxyReq.on('error', (err) => {
          if (fallbackToDirect) return sendRequest(null);
          finish(err);
        });
        if (bodyBuf) proxyReq.write(bodyBuf);
        proxyReq.end();
        return;
      }

      const connectReq = http.request({
        host: p.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: `${parsedUrl.hostname}:${port}`
      });
      activeTunnel = connectReq;

      connectReq.on('connect', (res, socket) => {
        if (settled) {
          socket.destroy();
          return;
        }
        if (res.statusCode !== 200) {
          socket.destroy();
          if (fallbackToDirect) return sendRequest(null);
          return finish(new Error(`代理 CONNECT 失败: HTTP ${res.statusCode}`));
        }
        const tlsSocket = tls.connect({
          socket,
          servername: parsedUrl.hostname,
          rejectUnauthorized: true
        }, () => {
          sendRequest(tlsSocket);
        });
        tlsSocket.on('error', (err) => {
          if (logger) logger(`Proxy TLS error (${targetUrl}): ${err.message}`);
          finish(err);
        });
      });

      connectReq.on('error', (err) => {
        if (logger) logger(`Proxy CONNECT error (${targetUrl}): ${err.message}`);
        if (fallbackToDirect) return sendRequest(null);
        finish(err);
      });

      connectReq.end();
    } catch (err) {
      if (fallbackToDirect) return sendRequest(null);
      finish(err);
    }
  });
}

module.exports = {
  normalizeProxyUrl,
  detectSystemProxy,
  requestUrl
};
