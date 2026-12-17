/**
 * 黄果短剧 HGhub 内容源
 *
 * 官网：https://huangguoai.com
 * 按站点当前 dx150-edge-v1 规则分配 public / dynamic / playback 通道。
 * 播放地址必须通过 playback 加密通道获取，不再使用旧的空 video_url 接口。
 * 图片封面继续使用站点公开的 AES-128-CBC 图片协议。
 */

export const meta = {
  id: 'huangguo.source',
  name: '黄果短剧',
  version: '1.4.0',
  updateUrl: 'https://cdn.jsdelivr.net/gh/603466551/HGhub-Plugin@main/plugins/huangguo.source.js',
  protocol: 1,
  kind: 'source',
  timeouts: { read: 30, playback: 60 },
  mature: true,
  defaultHeaders: {
    Referer: 'https://huangguoai.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  },
  description: '黄果短剧（huangguoai.com）：首页、分类、搜索、详情、分集；播放使用 dx150-edge-v1（P-256 ECDH + HKDF-SHA256 + AES-256-GCM）实时取 HLS。',
  linkDomains: ['huangguoai.com', 'www.huangguoai.com'],
};


const MAIN = 'https://huangguoai.com';
const MAIN_HOST = 'huangguoai.com';
// 官方最新地址页当前公布的可用线路；主线路失败时自动切换。
const API_BASES = [
  'https://f17d8.gcnvuvpqf.cc',
  'https://d2f1636icqru0f.cloudfront.net',
  'https://46a98.tzxlhplk.cc',
  MAIN,
  'https://d2prlw64zv3q3a.cloudfront.net',
  'https://btgfbp.gcnvuvpqf.cc',
  'https://fdu.gcnvuvpqf.cc',
  'https://619ad.spvozikpe.cc',
];
const API_BASE_SET = new Set(API_BASES);
const API_BASE_ATTEMPTS = 4;
const EDGE_REQUEST_TIMEOUT_MS = 3500;
const DX_ACTIVE_BASE_KEY = 'huangguo:active-api-base:v1';
const PUBLISH_PAGES = ['https://huangguoai.pages.dev/', 'https://huang-guo.pages.dev/'];
const MIRROR_MAX = 60;                 // 线路总数上限（含主站）
const PUBLISH_ARRAY_MAX = 256;         // 发布脚本单个数组的长度上限
const ENDPOINTS_KEY = 'endpoints:v2';  // 含探测排序的完整线路列表
const ENDPOINTS_TTL_SEC = 3600;
const PROBE_MAX = 4;
const PROBE_TIMEOUT_MS = 3000;
const PROBE_RESERVE_MS = 1000;
const PAGE_TIMEOUT_MS = 8000;
const PAGE_MAX_BYTES = 512 * 1024;
const LIST_SIZE = 20;

export default hg => {
  /* ───────── 封面 AES-128-CBC 变换（与客户端 src-tauri/src/media/image.rs 一致） ───────── */
  const COVER_TRANSFORM = {
    type: 'aes-cbc',
    key: hg.codec.base64Encode(hg.codec.utf8Encode('f5d965df75336270')),
    iv: hg.codec.base64Encode(hg.codec.utf8Encode('97b60394abc2fbe1')),
    padding: 'pkcs7',
  };

  /* ───────── 小工具 ───────── */

  const str = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const int = v => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };

  const imageRef = url => {
    const value = str(url);
    if (!value) return null;
    const resolved = /^https:\/\//i.test(value) ? value : (value.startsWith('/') ? currentBase() + value : null);
    return resolved ? { url: resolved, transform: COVER_TRANSFORM } : null;
  };

  const cursorPage = params => {
    if (!params.cursor) return 1;
    try {
      const parsed = JSON.parse(params.cursor);
      const page = Number(parsed && parsed.page);
      return Number.isInteger(page) && page > 0 ? page : 1;
    } catch {
      return 1;
    }
  };

  const nextPage = page => JSON.stringify({ page: page + 1 });

  /* ───────── 站点线路（当前选择由宿主保存，经 hg.endpoint 读取） ───────── */

  let activeBase = API_BASES[0];
  const currentBase = () => activeBase;

  const timeoutMs = (ctx, maximum) => {
    const deadline = ctx && Number.isFinite(ctx.deadline) ? ctx.deadline : null;
    if (deadline === null) return maximum;
    const remaining = Math.floor(deadline - Date.now());
    if (remaining <= 0) throw new hg.PluginError('TIMEOUT', '调用已超时');
    return Math.min(maximum, remaining);
  };

  const isControlError = error => error && (error.code === 'CANCELLED' || error.code === 'TIMEOUT');

  const httpError = status => {
    if (status === 401) return new hg.PluginError('AUTH_REQUIRED', '请先登录');
    if (status === 404) return new hg.PluginError('NOT_FOUND', '内容不存在');
    if (status === 429) return new hg.PluginError('RATE_LIMITED', '上游请求过于频繁');
    return new hg.PluginError('UPSTREAM_ERROR', `上游返回 HTTP ${status}`);
  };

  /** 上游信封 {status, msg, data} 的解包；非信封形状原样返回。 */
  const unwrap = body => {
    if (body && typeof body === 'object' && !Array.isArray(body) && typeof body.status === 'number') {
      if (body.status !== 1) {
        const message = str(body.msg) || '接口返回失败';
        const code = /(视频|作品|内容).{0,8}不存在/.test(message) ? 'NOT_FOUND' : 'UPSTREAM_ERROR';
        throw new hg.PluginError(code, message);
      }
      return body.data !== undefined ? body.data : null;
    }
    return body;
  };


  /* ───────── dx150-edge-v1：官方加密 API 通道 ───────── */
  const DX_PROTO = 'dx150-edge-v1';
  const DX_ENDPOINTS = {
    public: '/api/public/request',
    dynamic: '/api/dynamic/request',
    playback: '/api/playback/request',
    user: '/api/user/request',
  };
  const DX_MAX_SEQ = 16384;
  const DX_VISITOR_KEY = 'huangguo:visitor-id:v1';
  const dxSessions = Object.create(null);
  const dxOpening = Object.create(null);

  const CURVE = {
    p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
    gx: 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
    gy: 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
    n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
    b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
  };
  const modP = x => ((x % CURVE.p) + CURVE.p) % CURVE.p;
  function modPow(base, exp, mod) {
    let x = ((base % mod) + mod) % mod;
    let y = 1n;
    while (exp > 0n) {
      if (exp & 1n) y = (y * x) % mod;
      x = (x * x) % mod;
      exp >>= 1n;
    }
    return y;
  }
  const J_INF = { x: 0n, y: 1n, z: 0n };
  function jDouble(p) {
    if (p.z === 0n || p.y === 0n) return J_INF;
    const delta = modP(p.z * p.z);
    const gamma = modP(p.y * p.y);
    const beta = modP(p.x * gamma);
    const alpha = modP(3n * modP(p.x - delta) * modP(p.x + delta));
    const x3 = modP(alpha * alpha - 8n * beta);
    const z3 = modP((p.y + p.z) * (p.y + p.z) - gamma - delta);
    const y3 = modP(alpha * modP(4n * beta - x3) - 8n * modP(gamma * gamma));
    return { x: x3, y: y3, z: z3 };
  }
  function jAdd(p, q) {
    if (p.z === 0n) return q;
    if (q.z === 0n) return p;
    const z1z1 = modP(p.z * p.z);
    const z2z2 = modP(q.z * q.z);
    const u1 = modP(p.x * z2z2);
    const u2 = modP(q.x * z1z1);
    const s1 = modP(p.y * q.z * z2z2);
    const s2 = modP(q.y * p.z * z1z1);
    if (u1 === u2) return s1 === s2 ? jDouble(p) : J_INF;
    const h = modP(u2 - u1);
    const i = modP(4n * h * h);
    const j = modP(h * i);
    const r = modP(2n * (s2 - s1));
    const v = modP(u1 * i);
    const x3 = modP(r * r - j - 2n * v);
    const y3 = modP(r * modP(v - x3) - 2n * s1 * j);
    const z3 = modP(2n * p.z * q.z * h);
    return { x: x3, y: y3, z: z3 };
  }
  function pointToAffine(p) {
    if (p.z === 0n) return null;
    const zi = modPow(p.z, CURVE.p - 2n, CURVE.p);
    const zi2 = modP(zi * zi);
    return { x: modP(p.x * zi2), y: modP(p.y * zi2 * zi) };
  }
  function pointMul(k, pt) {
    let r = J_INF;
    let a = { x: pt.x, y: pt.y, z: 1n };
    let e = k;
    while (e > 0n) {
      if (e & 1n) r = jAdd(r, a);
      a = jDouble(a);
      e >>= 1n;
    }
    return pointToAffine(r);
  }
  function bytesToBig(u8) {
    let n = 0n;
    for (let i = 0; i < u8.length; i++) n = (n << 8n) | BigInt(u8[i]);
    return n;
  }
  function bigToBytes(n, len) {
    const out = new Uint8Array(len);
    let v = n;
    for (let i = len - 1; i >= 0; i--) {
      out[i] = Number(v & 255n);
      v >>= 8n;
    }
    return out;
  }
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function b64encode(input, urlSafe) {
    const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
    let out = '';
    for (let i = 0; i < u8.length; i += 3) {
      const left = u8.length - i;
      const n = (u8[i] << 16) | ((left > 1 ? u8[i + 1] : 0) << 8) | (left > 2 ? u8[i + 2] : 0);
      out += B64[(n >>> 18) & 63] + B64[(n >>> 12) & 63];
      out += left > 1 ? B64[(n >>> 6) & 63] : '=';
      out += left > 2 ? B64[n & 63] : '=';
    }
    return urlSafe ? out.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '') : out;
  }
  function b64decode(value, urlSafe) {
    let s = String(value || '');
    if (urlSafe) s = s.replace(/-/g, '+').replace(/_/g, '/');
    s = s.replace(/[^A-Za-z0-9+/]/g, '');
    const out = new Uint8Array(Math.ceil(s.length * 3 / 4));
    let acc = 0, bits = 0, at = 0;
    for (let i = 0; i < s.length; i++) {
      const v = B64.indexOf(s[i]);
      if (v < 0) continue;
      acc = (acc << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[at++] = (acc >>> bits) & 255;
      }
    }
    return out.subarray(0, at);
  }
  function joinBytes(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }
  const enc8 = value => new TextEncoder().encode(String(value));
  const asU8 = value => value instanceof Uint8Array ? value : new Uint8Array(value);
  const hmac256 = (key, data) => asU8(hg.crypto.hmac('sha256', asU8(key), asU8(data)));
  function hkdf32(ikm, salt, info) {
    const prk = hmac256(salt, ikm);
    return hmac256(prk, joinBytes(info, new Uint8Array([1])));
  }
  const hex = bytes => Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
  async function getVisitorId() {
    let current = null;
    try { current = await hg.storage.get(DX_VISITOR_KEY); } catch (_) {}
    if (typeof current === 'string' && /^[0-9a-f]{32}$/i.test(current)) return current.toLowerCase();
    const generated = hex(asU8(hg.crypto.randomBytes(16)));
    try { await hg.storage.set(DX_VISITOR_KEY, generated); } catch (_) {}
    return generated;
  }
  function isPublicGet(path, method) {
    if (method !== 'GET') return false;
    const p = String(path).split('?')[0];
    return p === '/api/videos'
      || /^\/api\/videos\/(category|sort|tag|user)\//.test(p)
      || p === '/api/videos/long'
      || p === '/api/videos/report-reasons'
      || /^\/api\/ranks\//.test(p)
      || p === '/api/posts'
      || /^\/api\/posts\/(category|tag|user)\//.test(p)
      || /^\/api\/posts\/\d+\/(adjacent|related)$/.test(p)
      || /^\/api\/feed\//.test(p)
      || p === '/api/home/latest'
      || /^\/api\/search\/(hot|suggest|tags\/hot)$/.test(p)
      || /^\/api\/site\/(categories|config|links|menus|meta|pages|sorts|transit|watermark)(\/|$)/.test(p)
      || p === '/api/tags'
      || p === '/api/topics'
      || /^\/api\/topics\//.test(p)
      || /^\/api\/users\/\d+\/stats$/.test(p);
  }
  function appendQuery(path, query) {
    if (!query || typeof query !== 'object') return path;
    const pairs = [];
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(item)));
    }
    if (!pairs.length) return path;
    return path + (path.includes('?') ? '&' : '?') + pairs.join('&');
  }
  function aadBytes(info, direction, seq, ts) {
    return enc8(info + '\n' + direction + '\n' + seq + '\n' + ts);
  }

  async function postEdgeJson(ctx, base, scope, envelope) {
    const response = await hg.http.fetch({
      url: base + DX_ENDPOINTS[scope],
      method: 'POST',
      headers: {
        Origin: base,
        Referer: base + '/',
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: { json: envelope },
      responseType: 'json',
      timeoutMs: timeoutMs(ctx, EDGE_REQUEST_TIMEOUT_MS),
      signal: ctx && ctx.signal,
      retry: 0,
    });
    const data = response && response.data;
    if (!response || !response.ok) {
      if (data && data.error === 'session_expired') {
        throw new hg.PluginError('SESSION_EXPIRED', '加密会话已过期');
      }
      throw httpError(response ? response.status : 0);
    }
    return data;
  }

  async function openDxSession(base, scope, ctx) {
    let scalar = bytesToBig(asU8(hg.crypto.randomBytes(32))) % CURVE.n;
    if (scalar === 0n) scalar = 1n;
    const publicPoint = pointMul(scalar, { x: CURVE.gx, y: CURVE.gy });
    if (!publicPoint) throw new hg.PluginError('CRYPTO_ERROR', 'P-256 公钥生成失败');
    const clientPublic = joinBytes(new Uint8Array([4]), joinBytes(bigToBytes(publicPoint.x, 32), bigToBytes(publicPoint.y, 32)));
    const hello = await postEdgeJson(ctx, base, scope, {
      v: 1,
      type: 'hello',
      client_pub: b64encode(clientPublic, true),
    });
    if (!hello || hello.v !== 1 || hello.type !== 'hello' || !hello.server_pub || !hello.salt
      || !hello.kid || !hello.sid || !hello.site
      || !Number.isFinite(Number(hello.server_time)) || !Number.isFinite(Number(hello.expires_at))) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '黄果加密握手响应无效');
    }
    const serverRaw = b64decode(hello.server_pub, true);
    if (serverRaw.length !== 65 || serverRaw[0] !== 4) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '黄果握手公钥格式无效');
    }
    const serverPoint = { x: bytesToBig(serverRaw.subarray(1, 33)), y: bytesToBig(serverRaw.subarray(33, 65)) };
    if (serverPoint.x >= CURVE.p || serverPoint.y >= CURVE.p
      || modP(serverPoint.y * serverPoint.y - (serverPoint.x * serverPoint.x * serverPoint.x - 3n * serverPoint.x + CURVE.b)) !== 0n) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '黄果握手公钥不在 P-256 曲线上');
    }
    const sharedPoint = pointMul(scalar, serverPoint);
    if (!sharedPoint) throw new hg.PluginError('CRYPTO_ERROR', 'P-256 共享密钥计算失败');
    const salt = b64decode(hello.salt, true);
    if (salt.length !== 32) throw new hg.PluginError('UPSTREAM_CHANGED', '黄果握手 salt 长度不正确');
    const shared = bigToBytes(sharedPoint.x, 32);
    const info = [DX_PROTO, scope, String(hello.site), String(hello.kid), String(hello.sid)].join('\n');
    const now = Math.floor(Date.now() / 1000);
    const expiresIn = Number(hello.expires_at) - Number(hello.server_time);
    if (expiresIn <= 0 || expiresIn > 600) throw new hg.PluginError('UPSTREAM_CHANGED', '黄果加密会话有效期异常');
    const session = {
      kid: String(hello.kid),
      sid: String(hello.sid),
      info,
      offset: Number(hello.server_time) - now,
      expiresAt: now + expiresIn,
      sequence: 0,
      requestKey: hkdf32(shared, salt, enc8(info + '\nreq')),
      responseKey: hkdf32(shared, salt, enc8(info + '\nres')),
    };
    const sessionKey = base + '|' + scope;
    dxSessions[sessionKey] = session;
    return session;
  }

  async function getDxSession(base, scope, ctx) {
    const sessionKey = base + '|' + scope;
    const now = Math.floor(Date.now() / 1000);
    const current = dxSessions[sessionKey];
    if (current && current.expiresAt > now + 5 && current.sequence < DX_MAX_SEQ) return current;
    if (!dxOpening[sessionKey]) {
      dxOpening[sessionKey] = openDxSession(base, scope, ctx).finally(() => { dxOpening[sessionKey] = null; });
    }
    return dxOpening[sessionKey];
  }

  async function dxCall(ctx, base, scope, method, path, body, attempt = 0) {
    const sessionKey = base + '|' + scope;
    const session = await getDxSession(base, scope, ctx);
    const seq = ++session.sequence;
    if (seq > DX_MAX_SEQ) {
      delete dxSessions[sessionKey];
      if (attempt < 1) return dxCall(ctx, base, scope, method, path, body, attempt + 1);
      throw new hg.PluginError('UPSTREAM_ERROR', '黄果加密会话序号超限');
    }
    const ts = Math.floor(Date.now() / 1000) + session.offset;
    const iv = new Uint8Array(12);
    iv[8] = (seq >>> 24) & 255;
    iv[9] = (seq >>> 16) & 255;
    iv[10] = (seq >>> 8) & 255;
    iv[11] = seq & 255;
    const requestBody = body === undefined ? '' : b64encode(enc8(JSON.stringify(body)), false);
    const packet = {
      method,
      path,
      body: requestBody,
      content_type: body === undefined ? '' : 'application/json',
      visitor_id: await getVisitorId(),
      channel_code: '',
    };
    const plain = enc8(JSON.stringify({ request: packet }));
    const cipher = asU8(hg.crypto.aesEncrypt({
      mode: 'gcm',
      key: session.requestKey,
      iv,
      aad: aadBytes(session.info, 'req', seq, ts),
    }, plain));
    let outer;
    try {
      outer = await postEdgeJson(ctx, base, scope, {
        v: 1,
        type: 'call',
        kid: session.kid,
        sid: session.sid,
        seq,
        ts,
        ciphertext: b64encode(cipher, true),
      });
    } catch (error) {
      if (error && error.code === 'SESSION_EXPIRED') {
        delete dxSessions[sessionKey];
        if (attempt < 1) return dxCall(ctx, base, scope, method, path, body, attempt + 1);
      }
      throw error;
    }
    if (!outer || outer.v !== 1 || outer.type !== 'result'
      || outer.kid !== session.kid || outer.sid !== session.sid
      || Number(outer.seq) !== seq || Number(outer.ts) !== ts || !outer.ciphertext) {
      delete dxSessions[sessionKey];
      throw new hg.PluginError('UPSTREAM_CHANGED', '黄果加密响应校验失败');
    }
    let decoded;
    try {
      decoded = asU8(hg.crypto.aesDecrypt({
        mode: 'gcm',
        key: session.responseKey,
        iv,
        aad: aadBytes(session.info, 'res', seq, ts),
      }, b64decode(outer.ciphertext, true)));
    } catch (_) {
      delete dxSessions[sessionKey];
      throw new hg.PluginError('UPSTREAM_CHANGED', '黄果加密响应解密失败');
    }
    let inner;
    try {
      inner = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded));
    } catch (_) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '黄果加密响应正文不是有效 JSON');
    }
    const innerStatus = Number(inner.status);
    const responseText = inner.body ? new TextDecoder('utf-8').decode(b64decode(inner.body, false)) : '';
    if (innerStatus !== 200) {
      let message = '黄果业务接口返回 HTTP ' + innerStatus;
      try {
        const parsedError = JSON.parse(responseText);
        if (parsedError && parsedError.msg) message += '：' + parsedError.msg;
        else if (parsedError && parsedError.error) message += '：' + parsedError.error;
      } catch (_) {}
      throw new hg.PluginError(innerStatus === 401 ? 'AUTH_REQUIRED' : 'UPSTREAM_ERROR', message);
    }
    if (!responseText) return null;
    try { return JSON.parse(responseText); }
    catch (_) { return responseText; }
  }

  async function getBaseCandidates() {
    let preferred = activeBase;
    try {
      const saved = await hg.storage.get(DX_ACTIVE_BASE_KEY);
      if (typeof saved === 'string' && API_BASE_SET.has(saved)) preferred = saved;
    } catch (_) {}
    const out = [];
    for (const base of [preferred, ...API_BASES]) if (!out.includes(base)) out.push(base);
    return out.slice(0, API_BASE_ATTEMPTS);
  }

  function retryableEndpointError(error, ctx) {
    if (!error || error.code === 'CANCELLED') return false;
    if (error.code === 'TIMEOUT') {
      const deadline = ctx && Number.isFinite(ctx.deadline) ? ctx.deadline : null;
      return deadline === null || deadline - Date.now() > 750;
    }
    if (error.code === 'NETWORK' || error.code === 'RATE_LIMITED') return true;
    if (error.code === 'UPSTREAM_ERROR') {
      return /HTTP (?:0|403|408|425|429|500|502|503|504)\b/.test(String(error.message || ''));
    }
    return false;
  }

  async function apiRequest(ctx, scope, method, path, body) {
    const bases = await getBaseCandidates();
    let lastError = null;
    const attempted = [];
    for (const base of bases) {
      attempted.push(base);
      activeBase = base;
      try {
        const result = await dxCall(ctx, base, scope, method, path, body);
        try { await hg.storage.set(DX_ACTIVE_BASE_KEY, base); } catch (_) {}
        return unwrap(result);
      } catch (error) {
        lastError = error;
        delete dxSessions[base + '|' + scope];
        delete dxOpening[base + '|' + scope];
        console.warn('[huangguo] API线路失败：', base, error && error.code, (error && error.message) || error);
        if (!retryableEndpointError(error, ctx)) throw error;
      }
    }
    const detail = lastError && lastError.message ? lastError.message : '未知网络错误';
    const code = lastError && lastError.code ? lastError.code : 'UPSTREAM_ERROR';
    throw new hg.PluginError(code, '黄果已自动尝试多条官方线路仍无法连接；线路：' + attempted.join('、') + '；最后错误：' + detail);
  }

  async function apiGet(ctx, path, { query } = {}) {
    const fullPath = appendQuery(path, query);
    const scope = isPublicGet(path, 'GET') ? 'public' : 'dynamic';
    return apiRequest(ctx, scope, 'GET', fullPath, undefined);
  }

  async function apiPost(ctx, path, body = {}) {
    return apiRequest(ctx, 'playback', 'POST', path, body);
  }

  /* ───────── 发布页镜像解析（JS-as-data，绝不执行远端脚本） ───────── */

  /** 保守词法器：注释、字符串、模板与正则不能引入声明。 */
  function jsTokens(source) {
    const out = [];
    let at = 0;
    const n = source.length;
    while (at < n) {
      const ch = source[at];
      if (/\s/.test(ch)) { at++; continue; }
      if (source.startsWith('//', at)) {
        const nl = source.indexOf('\n', at);
        if (nl < 0) break;
        at = nl + 1;
        continue;
      }
      if (source.startsWith('/*', at)) {
        const end = source.indexOf('*/', at + 2);
        if (end < 0) throw new Error('发布脚本注释未闭合');
        at = end + 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        const start = at;
        at++;
        while (at < n && source[at] !== ch) {
          if (source[at] === '\\') at++;
          at++;
        }
        if (at >= n) throw new Error('发布脚本字符串未闭合');
        at++;
        out.push(ch === '`' ? { t: 'other' } : { t: 'str', v: source.slice(start, at) });
        continue;
      }
      if (ch === '/') {
        // 除法一律按正则处理：发布数据不含算术，歧义输入直接失败。
        at++;
        let inClass = false;
        while (at < n) {
          const c = source[at];
          if (c === '\\') { at += 2; continue; }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) break;
          else if (c === '\n' || c === '\r') throw new Error('发布脚本包含不支持的表达式');
          at++;
        }
        if (at >= n) throw new Error('发布脚本表达式未闭合');
        at++;
        while (at < n && /[a-z]/i.test(source[at])) at++;
        out.push({ t: 'other' });
        continue;
      }
      if (/[a-z_$]/i.test(ch)) {
        const start = at;
        at++;
        while (at < n && /[\w$]/.test(source[at])) at++;
        out.push({ t: 'id', v: source.slice(start, at) });
      } else {
        out.push({ t: 'sym', v: ch });
        at++;
      }
    }
    return out;
  }

  /** 字符串字面量去引号与转义；控制字符与不支持转义直接失败。 */
  function jsUnescape(raw) {
    const body = raw.slice(1, -1);
    let out = '';
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (ch !== '\\') {
        const code = ch.codePointAt(0);
        if (code < 0x20 || code === 0x7f) throw new Error('镜像字符串含控制字符');
        out += ch;
        continue;
      }
      i++;
      const esc = body[i];
      if (esc === '\\' || esc === "'" || esc === '"' || esc === '/') {
        out += esc;
      } else if (esc === 'x') {
        const code = body.slice(i + 1, i + 3);
        i += 2;
        if (!/^[0-9a-f]{2}$/i.test(code)) throw new Error('镜像字符串转义无效');
        out += String.fromCharCode(parseInt(code, 16));
      } else if (esc === 'u') {
        const code = body.slice(i + 1, i + 5);
        i += 4;
        if (!/^[0-9a-f]{4}$/i.test(code)) throw new Error('镜像字符串转义无效');
        const cp = parseInt(code, 16);
        if (cp > 0x10ffff) throw new Error('镜像字符串转义无效');
        out += String.fromCodePoint(cp);
      } else {
        throw new Error('镜像字符串含不支持的转义');
      }
    }
    return out;
  }

  /** 只接受顶层 var/let/const 的字面量字符串数组。 */
  function jsArray(tokens, name) {
    let depth = 0;
    let result = null;
    for (let at = 0; at < tokens.length; at++) {
      const token = tokens[at];
      const isDecl = token.t === 'id' && (token.v === 'var' || token.v === 'let' || token.v === 'const');
      if (depth === 0 && isDecl && tokens[at + 1] && tokens[at + 1].t === 'id' && tokens[at + 1].v === name) {
        if (result !== null) throw new Error(`发布脚本重复声明 ${name}`);
        const eq = tokens[at + 2];
        const bracket = tokens[at + 3];
        if (!eq || eq.t !== 'sym' || eq.v !== '=' || !bracket || bracket.t !== 'sym' || bracket.v !== '[') {
          throw new Error(`发布脚本的 ${name} 必须是字符串数组`);
        }
        let cursor = at + 4;
        const values = [];
        while (!(tokens[cursor] && tokens[cursor].t === 'sym' && tokens[cursor].v === ']')) {
          const item = tokens[cursor];
          if (!item || item.t !== 'str') throw new Error(`发布脚本的 ${name} 含非字符串值`);
          if (values.length >= PUBLISH_ARRAY_MAX) throw new Error(`${name} 超出发布数组长度上限`);
          values.push(jsUnescape(item.v));
          cursor++;
          const next = tokens[cursor];
          if (next && next.t === 'sym' && next.v === ',') cursor++;
          else if (!(next && next.t === 'sym' && next.v === ']')) throw new Error(`发布脚本的 ${name} 数组格式无效`);
        }
        const after = tokens[cursor + 1];
        if (after && !(after.t === 'sym' && after.v === ';')) throw new Error(`发布脚本的 ${name} 不能使用动态表达式`);
        result = values;
      }
      if (token.t === 'sym' && (token.v === '(' || token.v === '{' || token.v === '[')) depth++;
      else if (token.t === 'sym' && (token.v === ')' || token.v === '}' || token.v === ']')) depth = Math.max(0, depth - 1);
    }
    return result;
  }

  const BLOCKED_HOST_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa', 'huangguoai.ai'];

  function validDnsLabel(value) {
    return value.length >= 1 && value.length <= 63 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(value);
  }

  function validDnsName(value) {
    if (value.length > 253 || !value.includes('.')) return false;
    if (!value.split('.').every(validDnsLabel)) return false;
    if (BLOCKED_HOST_SUFFIXES.some(suffix => value === suffix || value.endsWith('.' + suffix))) return false;
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(value)) return false; // 字面 IPv4
    return true;
  }

  function parseMirrors(js) {
    const tokens = jsTokens(js);
    const domains = jsArray(tokens, 'urls') || [];
    const subs = jsArray(tokens, 'subdomains') || [];
    if (!domains.length) throw new Error('发布脚本中没有找到镜像域名');
    const hosts = [];
    const seen = new Set();
    outer: for (const rawDomain of domains) {
      const domain = rawDomain.trim().replace(/\/+$/, '').toLowerCase();
      if (!validDnsName(domain)) continue;
      const candidates = subs.length
        ? subs.map(s => s.trim().toLowerCase()).filter(validDnsLabel).map(s => `${s}.${domain}`)
        : [domain];
      for (const host of candidates) {
        if (!validDnsName(host) || seen.has(host)) continue;
        seen.add(host);
        hosts.push(host);
        if (hosts.length >= MIRROR_MAX) break outer;
      }
    }
    if (!hosts.length) throw new Error('发布脚本中没有合法镜像地址');
    return hosts;
  }

  const originOf = url => {
    const match = /^https:\/\/([^\/?#]+)/i.exec(url);
    return match ? 'https://' + match[1].toLowerCase() : null;
  };

  /** 只接受发布页同源、文件名为 publish.js 的 HTTPS 脚本地址。 */
  function scriptSrc(page, html) {
    const re = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
    let match;
    while ((match = re.exec(html))) {
      const src = match[1] ?? match[2] ?? match[3];
      if (!src) continue;
      const trimmed = src.trim();
      if (/[\x00-\x1f\x7f]/.test(trimmed)) continue;
      const origin = originOf(page);
      if (!origin) continue;
      let path = null;
      if (/^https:\/\//i.test(trimmed)) {
        const parsed = /^https:\/\/([^\/?#]+)([^#]*)/i.exec(trimmed);
        if (!parsed || parsed[1].includes('@')) continue;
        if ('https://' + parsed[1].toLowerCase() !== origin) continue;
        path = parsed[2] || '/';
      } else if (trimmed.startsWith('//')) {
        continue; // 协议相对地址跨源，拒绝
      } else if (trimmed.startsWith('/')) {
        path = trimmed;
      } else {
        // 相对路径：按发布页目录解析（等同 URL join 的保守子集）
        const pagePath = page.slice(origin.length).split(/[?#]/)[0] || '/';
        const dir = pagePath.slice(0, pagePath.lastIndexOf('/') + 1);
        path = dir + (trimmed.startsWith('./') ? trimmed.slice(2) : trimmed);
      }
      if (path.includes('#') || path.includes('..')) continue;
      if (path.split('?')[0].split('/').pop() !== 'publish.js') continue;
      return origin + path;
    }
    throw new Error('地址发布页没有同源 publish.js 脚本');
  }

  async function mirrorsFromPage(page, ctx) {
    const pageRes = await hg.http.fetch({
      url: page,
      responseType: 'text',
      timeoutMs: timeoutMs(ctx, PAGE_TIMEOUT_MS),
      maxBytes: PAGE_MAX_BYTES,
      credentials: 'omit',
      signal: ctx.signal,
    });
    if (!pageRes.ok) throw new Error(`HTTP ${pageRes.status}`);
    const pageOrigin = originOf(page);
    if (originOf(pageRes.url) !== pageOrigin) throw new Error('发布页跳转到了非可信地址');
    const script = scriptSrc(page, pageRes.data);
    const jsRes = await hg.http.fetch({
      url: script,
      responseType: 'text',
      timeoutMs: timeoutMs(ctx, PAGE_TIMEOUT_MS),
      maxBytes: PAGE_MAX_BYTES,
      credentials: 'omit',
      signal: ctx.signal,
    });
    if (!jsRes.ok) throw new Error(`HTTP ${jsRes.status}`);
    if (originOf(jsRes.url) !== pageOrigin) throw new Error('发布脚本跳转到了非可信地址');
    return parseMirrors(jsRes.data);
  }

  /** 两页结果交错去重；一个发布页失败不丢弃另一页。 */
  function mergeMirrors(lists) {
    const out = [];
    const seen = new Set([MAIN_HOST]);
    for (let index = 0; index < MIRROR_MAX; index++) {
      for (const list of lists) {
        if (index >= list.length) continue;
        const host = list[index];
        if (seen.has(host)) continue;
        seen.add(host);
        out.push(host);
        if (out.length >= MIRROR_MAX - 1) return out;
      }
    }
    return out;
  }

  const hostToEndpoint = host => ({ id: host, label: host, url: `https://${host}` });

  async function probeMirror(host, ctx, maximum) {
    const response = await hg.http.fetch({
      url: `https://${host}/api/videos`,
      query: { page: 1, size: 1 },
      responseType: 'json',
      timeoutMs: timeoutMs(ctx, maximum),
      signal: ctx.signal,
      credentials: 'omit',
      redirect: 'manual',
      maxBytes: PAGE_MAX_BYTES,
    });
    if (!response.ok) return false;
    const data = unwrap(response.data);
    return !!data && Array.isArray(data.items) && data.items.every(item => cardOf(item) !== null);
  }

  async function listEndpoints() {
    return [{ id: 'main', label: '黄果官网（固定线路）', url: MAIN }];
  }

  /* ───────── 数据映射 ───────── */

  function cardOf(v) {
    if (!v || typeof v !== 'object') return null;
    const numericId = Number(v.id !== undefined ? v.id : v.video_id);
    if (!Number.isInteger(numericId) || numericId <= 0) return null;
    const item = {
      id: String(numericId),
      title: str(v.title) || `作品 ${numericId}`,
      type: 'short',
    };
    const cover = imageRef(v.cover);
    if (cover) item.cover = cover;
    const description = str(v.description) || str(v.desc);
    if (description) item.description = description;
    if (Array.isArray(v.tags)) {
      const tags = v.tags.filter(t => typeof t === 'string' && t.trim()).slice(0, 20);
      if (tags.length) item.tags = tags;
    }
    const score = Number(v.score);
    if (Number.isFinite(score) && score > 0) item.score = Math.min(10, score);
    const count = int(v.episode_count);
    if (count > 0) item.episodeCount = count;
    const total = int(v.total_episodes);
    if (total > 0) item.totalEpisodes = total;
    if (v.is_finished === true || v.is_finished === 1) item.status = 'finished';
    else if (count > 0) item.status = 'ongoing';
    const counts = (v.counts && typeof v.counts === 'object') ? v.counts : {};
    const stats = {};
    const plays = int(v.hot) || int(v.metric_value) || int(counts.hot);
    if (plays > 0) stats.plays = plays;
    const likes = int(v.like_count) || int(counts.like);
    if (likes > 0) stats.likes = likes;
    const favorites = int(v.collect_count) || int(counts.collect);
    if (favorites > 0) stats.favorites = favorites;
    const comments = int(v.comment_count) || int(counts.comment);
    if (comments > 0) stats.comments = comments;
    if (Object.keys(stats).length) item.stats = stats;
    if (v.author && typeof v.author === 'object') {
      const authorId = Number(v.author.id);
      if (Number.isInteger(authorId) && authorId > 0) {
        const author = { id: String(authorId), name: str(v.author.name) || `作者 ${authorId}` };
        const avatar = imageRef(v.author.avatar);
        if (avatar) author.avatar = avatar;
        const followers = int(v.author.followers);
        if (followers > 0) author.followers = followers;
        item.author = author;
      }
    }
    return item;
  }

  function pageOf(data, mapper) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
      throw new hg.PluginError('UPSTREAM_CHANGED', '上游列表结构已变化');
    }
    const items = data.items.map(mapper).filter(Boolean).slice(0, 100);
    const pagination = (data.pagination && typeof data.pagination === 'object') ? data.pagination : {};
    const page = Number(pagination.page) || 1;
    const pages = Number(pagination.pages) || 0;
    const out = { items, next: page < pages ? nextPage(page) : null };
    const total = Number(pagination.total);
    if (Number.isFinite(total) && total > 0) out.total = total;
    return out;
  }

  function episodesOf(data) {
    let raw = Array.isArray(data.episodes)
      ? data.episodes.filter(e => e && typeof e === 'object')
      : [];
    if (!raw.length) {
      const count = Math.min(int(data.episode_count), 5000);
      raw = Array.from({ length: count }, (_, index) => ({ ep_num: index + 1 }));
    }
    const episodes = [];
    const seen = new Set();
    for (const e of raw) {
      if (episodes.length >= 5000) break;
      const num = Number(e.ep_num);
      if (!Number.isInteger(num) || num <= 0 || seen.has(num)) continue;
      seen.add(num);
      const episode = { id: String(num), index: episodes.length + 1, episodeNumber: num, label: String(num) };
      const title = str(e.title);
      if (title) episode.title = title;
      const duration = Number(e.duration);
      if (Number.isFinite(duration) && duration > 0) episode.durationSec = duration;
      episodes.push(episode);
    }
    return episodes;
  }

  function commentOf(c) {
    if (!c || typeof c !== 'object') return null;
    const numericId = Number(c.id);
    if (!Number.isInteger(numericId) || numericId <= 0) return null;
    const text = str(c.text);
    if (!text) return null;
    const out = {
      id: String(numericId),
      author: { name: str(c.nickname) || '匿名' },
      text,
    };
    const avatar = imageRef(c.avatar);
    if (avatar) out.author.avatar = avatar;
    const likes = int(c.like_count);
    if (likes > 0) out.likes = likes;
    if (c.liked === true) out.liked = true;
    const replyCount = int(c.reply_count);
    if (replyCount > 0) out.replyCount = replyCount;
    if (c.is_pinned === true || c.is_pinned === 1) out.pinned = true;
    const region = str(c.ip_region);
    if (region) out.region = region;
    if (Array.isArray(c.reply_list)) {
      const replies = c.reply_list.map(commentOf).filter(Boolean).slice(0, 3);
      if (replies.length) out.replies = replies;
    }
    return out;
  }

  /* ───────── 能力：endpoints ───────── */

  const endpoints = { list: listEndpoints };

  /* ───────── 能力：home ───────── */

  async function getSections(params, ctx) {
    // 官网首页的现行接口是 /api/home；一次请求即可拿到精选、最新和分类推荐。
    const data = await apiGet(ctx, '/api/home');
    if (!data || typeof data !== 'object') throw new hg.PluginError('UPSTREAM_CHANGED', '首页数据结构无效');
    const sections = [];
    const featured = Array.isArray(data.featured) ? data.featured.map(cardOf).filter(Boolean) : [];
    const latest = Array.isArray(data.latest) ? data.latest.map(cardOf).filter(Boolean) : [];
    if (featured.length) sections.push({ id: 'featured', title: '精选推荐', layout: 'row', items: featured.slice(0, LIST_SIZE) });
    if (latest.length) sections.push({ id: 'latest', title: '最近更新', layout: 'row', items: latest.slice(0, LIST_SIZE), more: true });
    const groups = Array.isArray(data.cate_rec) ? data.cate_rec : [];
    for (const group of groups.slice(0, 4)) {
      const items = Array.isArray(group && group.videos) ? group.videos.map(cardOf).filter(Boolean) : [];
      if (items.length) {
        const id = str(group.cate_id) || String(sections.length);
        sections.push({ id: 'category-' + id, title: str(group.cate_name) || '分类推荐', layout: 'row', items: items.slice(0, LIST_SIZE) });
      }
    }
    if (!sections.length) throw new hg.PluginError('UPSTREAM_CHANGED', '首页数据不可用');
    return { items: sections, next: null };
  }

  async function listSection(params, ctx) {
    if (params.sectionId !== 'latest') throw new hg.PluginError('NOT_FOUND', '未知分区');
    const page = cursorPage(params);
    const data = await apiGet(ctx, '/api/home/latest', { query: { page, size: LIST_SIZE } });
    if (!data || !Array.isArray(data.items)) throw new hg.PluginError('UPSTREAM_CHANGED', '最近更新列表结构已变化');
    const items = data.items.map(cardOf).filter(Boolean).slice(0, LIST_SIZE);
    const total = Number(data.total);
    const size = Number(data.size) > 0 ? Number(data.size) : LIST_SIZE;
    const pages = total > 0 ? Math.ceil(total / size) : (items.length >= size ? page + 1 : page);
    const out = { items, next: page < pages ? nextPage(page) : null };
    if (Number.isFinite(total) && total > 0) out.total = total;
    return out;
  }

  const home = { getSections, listSection };

  /* ───────── 能力：feed ───────── */

  async function feedList(params, ctx) {
    const page = cursorPage(params);
    const data = await apiGet(ctx, '/api/feed/recommend', { query: { page, size: LIST_SIZE } });
    const result = pageOf(data, cardOf);
    for (const item of result.items) item.entryEpisodeId = '1';
    return result;
  }

  const feed = { list: feedList };

  /* ───────── 能力：catalog ───────── */

  const CATEGORIES = [
    { id: 'all', label: '全部短剧' },
    { id: 'ai-duanju', label: 'AI 短剧' },
    { id: 'ai-manju', label: 'AI 漫剧' },
  ];
  const SORTS = [{ id: 'latest', label: '最新' }];

  function getCategories() {
    return CATEGORIES.map(category => ({ ...category, sorts: SORTS }));
  }

  async function catalogList(params, ctx) {
    const category = CATEGORIES.find(c => c.id === params.categoryId);
    if (!category) throw new hg.PluginError('NOT_FOUND', '未知分类');
    const page = cursorPage(params);
    const query = { page, size: LIST_SIZE };
    if (params.sort) query.sort = params.sort;
    const path = category.id === 'all' ? '/api/videos' : `/api/videos/category/${category.id}`;
    const data = await apiGet(ctx, path, { query });
    return pageOf(data, cardOf);
  }

  const catalog = { getCategories, list: catalogList };

  /* ───────── 能力：search ───────── */

  async function search(params, ctx) {
    const query = str(params.query);
    if (!query) return { items: [], next: null };
    const page = cursorPage(params);
    const data = await apiGet(ctx, '/api/search', { query: { q: query, type: 'video', page, size: LIST_SIZE } });
    return pageOf(data, cardOf);
  }

  const searchCapability = { search };

  /* ───────── 能力：media ───────── */

  async function getDetail({ id }, ctx) {
    const vid = Number(id);
    if (!Number.isInteger(vid) || vid <= 0) throw new hg.PluginError('INVALID_ARGUMENT', '无效的作品 ID');
    const data = await apiGet(ctx, `/api/videos/${vid}`);
    const item = cardOf(data);
    if (!item) throw new hg.PluginError('UPSTREAM_CHANGED', '详情结构已变化');
    const episodes = episodesOf(data);
    if (!episodes.length) throw new hg.PluginError('UPSTREAM_CHANGED', '分集信息缺失');
    const detail = { ...item, playlists: [{ id: 'main', kind: 'main', label: '正片', episodes }] };
    if (data.interaction && typeof data.interaction === 'object') {
      const interaction = {};
      if (data.interaction.liked === true) interaction.liked = true;
      if (data.interaction.collected === true) interaction.favorited = true;
      if (Object.keys(interaction).length) detail.interaction = interaction;
    }
    const created = str(data.created_at);
    if (created) {
      const ts = Date.parse(created);
      if (Number.isFinite(ts)) {
        detail.publishedAt = ts;
        detail.year = new Date(ts).getFullYear();
      }
    }
    return detail;
  }

  /** 与客户端 normalize_play_info 一致：streams.main/hevc 回填 video_url，缺 main 时用 hevc 兜底。 */
  function normalizePlay(info) {
    if (!info || typeof info !== 'object') return null;
    const streams = (info.streams && typeof info.streams === 'object') ? info.streams : {};
    const pick = v => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const main = pick(info.video_url) || pick(streams.main) || pick(streams.preview);
    const hevc = pick(info.video_url_hevc) || pick(streams.hevc);
    if (!main && !hevc) return null;
    return { main, hevc, duration: info.duration };
  }

  async function resolvePlayback(params, ctx) {
    const vid = Number(params.mediaId);
    const ep = Number(params.episodeId);
    if (!Number.isInteger(vid) || vid <= 0 || !Number.isInteger(ep) || ep <= 0) {
      throw new hg.PluginError('INVALID_ARGUMENT', '无效的作品或分集 ID');
    }
    const play = normalizePlay(await apiPost(ctx, `/api/videos/${vid}/episodes/${ep}/playback`, {}));
    if (!play) throw new hg.PluginError('UPSTREAM_CHANGED', '黄果播放接口没有返回有效的 streams.main / streams.hevc 地址');
    const candidates = [];
    if (play.main) candidates.push({ url: play.main, codec: 'h264', label: '标准' });
    if (play.hevc) candidates.push({ url: play.hevc, codec: 'hevc', label: 'HEVC' });
    const order = Array.isArray(params.codecs) ? params.codecs : [];
    candidates.sort((a, b) => {
      const ia = order.indexOf(a.codec);
      const ib = order.indexOf(b.codec);
      return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib);
    });
    const out = {
      streams: candidates.map(c => ({
        url: c.url,
        kind: 'media',
        format: 'hls',
        codec: c.codec,
        label: c.label,
      })),
    };
    const duration = Number(play.duration);
    if (Number.isFinite(duration) && duration > 0) out.durationSec = duration;
    return out;
  }

  const media = { getDetail, resolvePlayback };

  /* ───────── 能力：comments（只读） ───────── */

  async function commentsList(params, ctx) {
    const target = params.target;
    if (!target || target.kind !== 'media') throw new hg.PluginError('UNSUPPORTED', '仅支持作品评论');
    const vid = Number(target.mediaId);
    if (!Number.isInteger(vid) || vid <= 0) throw new hg.PluginError('INVALID_ARGUMENT', '无效的作品 ID');
    const ep = target.episodeId ? Number(target.episodeId) : 1;
    if (!Number.isInteger(ep) || ep <= 0) throw new hg.PluginError('INVALID_ARGUMENT', '无效的分集 ID');
    const page = cursorPage(params);
    const data = await apiGet(ctx, `/api/videos/${vid}/comments`, { query: { ep, page, size: LIST_SIZE } });
    return pageOf(data, commentOf);
  }

  const comments = { list: commentsList };

  return { endpoints, home, feed, catalog, search: searchCapability, media, comments };
};
