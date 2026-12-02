export const meta = {
  id: 'hongguo.source',
  name: '红果短剧',
  version: '1.1.0',
  updateUrl: 'https://raw.githubusercontent.com/603466551/HGhub-Plugin/main/plugins/hongguo.source.js',
  protocol: 1,
  kind: 'source',
  description: '红果短剧官网内容源：真人剧、漫剧、AI剧、热播榜、搜索、详情、分集与官网公开播放地址。',
  author: 'community',
  linkDomains: ['hongguoduanju.com', 'www.hongguoduanju.com'],
  defaultHeaders: {
    Referer: 'https://hongguoduanju.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  },
  timeouts: { read: 15, playback: 15 },
};
const SITE = 'https://hongguoduanju.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const TYPES = [
  { id: 'real-drama', label: '真人剧' },
  { id: 'comic-drama', label: '漫剧' },
  { id: 'ai-drama', label: 'AI剧' },
];
const RANKS = [
  { id: 'rank:hot-drama', label: '综合热播榜', path: 'hot-drama' },
  { id: 'rank:hot-real-drama', label: '真人剧榜', path: 'hot-real-drama' },
  { id: 'rank:hot-comic-drama', label: '漫剧榜', path: 'hot-comic-drama' },
  { id: 'rank:hot-ai-drama', label: 'AI剧榜', path: 'hot-ai-drama' },
];
export default function (hg) {
  const cache = Object.create(null);
  function fail(code, message) { throw new hg.PluginError(code, message); }
  function pageOf(value) { const n = parseInt(value || '1', 10); return Number.isFinite(n) && n > 0 ? Math.min(n, 50) : 1; }
  function cleanText(value) {
    return String(value == null ? '' : value)
      .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/gi, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
  }
  function cleanUrl(value) { return String(value || '').replace(/\u002F/gi, '/').replace(/\\//g, '/').replace(/\u0026/gi, '&').replace(/&amp;/g, '&'); }
  function safeHttps(value) {
    const raw = cleanUrl(value).trim().replace(/[\u0000-\u0020]+/g, '');
    if (!raw) return '';
    // 官网 CDN 签名 URL 原样保留；先用宽松正则提取，避免 URL 构造器
    // 因签名参数、转义字符或非标准 query 格式拒绝真实播放地址。
    const match = raw.match(/https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/[^\s"'<>]*/i);
    if (!match) return '';
    const candidate = match[0].replace(/[),;]+$/, '');
    if (!/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\//i.test(candidate)) return '';
    if (/^https:\/\/[^/]*@/i.test(candidate)) return '';
    return candidate;
  }
  function headers() { return { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/json, text/plain, */*', 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: SITE + '/' }; }
  async function getText(path, ctx) {
    const res = await hg.http.fetch({ url: SITE + path, method: 'GET', headers: headers(), responseType: 'text', timeoutMs: 12000, retry: 1, signal: ctx && ctx.signal });
    if (!res.ok) fail(res.status === 404 ? 'NOT_FOUND' : 'UPSTREAM_ERROR', '红果页面请求失败（HTTP ' + res.status + '）');
    if (typeof res.data !== 'string' || !res.data) fail('UPSTREAM_CHANGED', '红果页面没有返回 HTML');
    return res.data;
  }
  async function getJson(path, ctx) {
    const res = await hg.http.fetch({ url: SITE + path, method: 'GET', headers: Object.assign(headers(), { Accept: 'application/json, text/plain, */*' }), responseType: 'json', timeoutMs: 10000, retry: 1, signal: ctx && ctx.signal });
    if (!res.ok) fail('UPSTREAM_ERROR', '红果接口请求失败（HTTP ' + res.status + '）');
    if (!res.data || typeof res.data !== 'object') fail('UPSTREAM_CHANGED', '红果接口返回格式已变化');
    return res.data;
  }
  function postJson(path, body, ctx) {
    return hg.http.fetch({ url: SITE + path, method: 'POST', headers: Object.assign(headers(), { Accept: 'application/json', 'Content-Type': 'application/json' }), body: { json: body }, responseType: 'json', timeoutMs: 10000, retry: 0, signal: ctx && ctx.signal });
  }
  function readRouterData(html) {
    const source = String(html), match = source.match(/(?:window\.)?_ROUTER_DATA\s*=\s*(\{)/);
    if (!match) fail('UPSTREAM_CHANGED', '红果页面没有目录数据');
    const start = match.index + match[0].length - 1;
    let depth = 0, quoted = false, escaped = false;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (quoted) { if (escaped) escaped = false; else if (ch === '\\') escaped = true; else if (ch === '"') quoted = false; }
      else if (ch === '"') quoted = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try { return JSON.parse(source.slice(start, i + 1)); }
        catch (_) { fail('UPSTREAM_CHANGED', '红果页面内嵌数据解析失败'); }
      }
    }
    fail('UPSTREAM_CHANGED', '红果页面内嵌数据不完整');
  }
  function mapSeries(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.series_id || raw.id || raw.video_id || '').trim();
    const title = cleanText(raw.series_name || raw.series_title || raw.title || raw.name || '');
    if (!/^\d{6,}$/.test(id) || !title) return null;
    const item = { id, title, type: 'short' };
    const cover = safeHttps(raw.series_cover || raw.cover || raw.cover_url || ''); if (cover) item.cover = cover;
    const intro = cleanText(raw.series_intro || raw.description || raw.intro || ''); if (intro) item.description = intro.slice(0, 3000);
    const count = Number(raw.episode_cnt || raw.episode_count || raw.episodeVids && raw.episodeVids.length || 0);
    if (Number.isFinite(count) && count > 0) { item.episodeCount = count; item.totalEpisodes = count; }
    const tags = Array.isArray(raw.tags) ? raw.tags : Array.isArray(raw.category_list) ? raw.category_list : [];
    const labels = tags.map(x => typeof x === 'string' ? x : x && (x.name || x.title || x.tag_name)).filter(Boolean).map(String).slice(0, 12);
    if (labels.length) item.tags = labels;
    return item;
  }
  function mapRows(rows) {
    const out = [], seen = Object.create(null);
    for (const raw of rows || []) { const item = mapSeries(raw); if (item && !seen[item.id]) { seen[item.id] = true; out.push(item); } }
    return out;
  }
  function findCategoryData(router, category) {
    for (const value of Object.values(router && router.loaderData || {})) if (value && value.categoryRoute && value.categoryRoute.contentType === category) return value;
    return null;
  }
  function decodeHtml(value) {
    return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|quot|apos|amp|lt|gt);/gi, (entity, key) => {
      if (key[0] !== '#') return ({ quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' })[key.toLowerCase()];
      const code = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      try { return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity; } catch (_) { return entity; }
    });
  }
  function parseRanking(html, category) {
    const seen = Object.create(null), out = [], articles = String(html).match(/<article\b[^>]*>[\s\S]*?<\/article>/gi) || [];
    for (const article of articles) {
      const heading = article.match(/<h2\b[^>]*\bid=["']rank-title-(\d+)["'][^>]*>([\s\S]*?)<\/h2>/i);
      if (!heading || !article.includes('/detail?series_id=' + heading[1])) continue;
      const title = decodeHtml(heading[2].replace(/<[^>]*>/g, ' ')).trim();
      const coverMatch = article.match(/<img\b[^>]*\bsrc=(?:"([^"]*)"|'([^']*)')/i);
      const cover = safeHttps(coverMatch ? (coverMatch[1] || coverMatch[2]) : '');
      const item = { id: heading[1], title, type: 'short' }; if (cover) item.cover = cover;
      const heatMatch = article.match(/[\d,.]+\s*[万亿]?\s*(?:热度|热搜)/); if (heatMatch) item.description = heatMatch[0];
      if (!seen[item.id]) { seen[item.id] = true; out.push(item); }
    }
    if (!out.length) {
      const links = String(html).match(/<a\b[^>]*href=["'][^"']*detail\?series_id=(\d+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi) || [];
      for (const link of links) {
        const m = link.match(/series_id=(\d+)/), title = decodeHtml(link.replace(/^[\s\S]*?>/, '').replace(/<[^>]*>/g, ' ')).trim();
        if (!m || !title || seen[m[1]]) continue;
        seen[m[1]] = true; out.push({ id: m[1], title, type: 'short', entryEpisodeId: '1' });
      }
    }
    if (!out.length) fail('UPSTREAM_CHANGED', '红果榜单页面结构已变化：' + category);
    return out;
  }
  async function browseCategory(category, page, genre, ctx) {
    const pg = pageOf(page);
    if (TYPES.some(x => x.id === category)) {
      const path = '/category/' + category + (genre ? '/' + encodeURIComponent(genre) : '') + (pg > 1 ? '?page=' + pg : '');
      const html = await getText(path, ctx), data = findCategoryData(readRouterData(html), category);
      if (!data || data.isSuccess === false || !Array.isArray(data.recommendList)) fail('UPSTREAM_CHANGED', '红果分类数据结构已变化');
      const items = mapRows(data.recommendList), pages = Number(data.pagination && data.pagination.totalPages || 0);
      return { items, next: pages > pg ? String(pg + 1) : items.length >= 20 ? String(pg + 1) : null };
    }
    const rank = RANKS.find(x => x.path === category);
    if (rank) {
      const html = await getText('/rank/' + rank.path + (pg > 1 ? '?page=' + pg : ''), ctx), items = parseRanking(html, rank.path);
      return { items, next: items.length >= 20 && pg < 50 ? String(pg + 1) : null };
    }
    fail('INVALID_ARGUMENT', '不支持的红果分类');
  }
  async function searchOfficial(query, page, ctx) {
    const q = String(query || '').trim(); if (!q) return { items: [], next: null };
    const pg = pageOf(page), payload = await getJson('/api/search/result?aid=8662&query=' + encodeURIComponent(q) + '&page=' + pg, ctx);
    if (!Array.isArray(payload.searchList)) fail('UPSTREAM_CHANGED', '红果搜索结果结构已变化');
    const rows = payload.searchList.map(x => x && x.video_data && Object.keys(x.video_data).length ? x.video_data : x), items = mapRows(rows);
    if (payload.searchList.length && !items.length) fail('UPSTREAM_CHANGED', '红果搜索字段发生变化，无法识别结果');
    return { items, next: payload.hasMore === true && pg < 50 ? String(pg + 1) : null };
  }
  function findPlayerData(router, sid) {
    for (const value of Object.values(router && router.loaderData || {})) if (value && value.seriesDetail && String(value.seriesDetail.series_id || '') === String(sid) && value.isSuccess !== false) return value;
    return null;
  }
  async function loadDetail(sid, ctx) {
    const cached = cache['detail:' + sid]; if (cached && cached.expires > Date.now()) return cached.value;
    const html = await getText('/player/' + encodeURIComponent(sid), ctx), data = findPlayerData(readRouterData(html), sid);
    if (!data) fail('NOT_FOUND', '红果没有返回这部剧的详情');
    const raw = data.seriesDetail, item = mapSeries({
      series_id: sid, series_name: raw.series_name, series_cover: raw.series_cover,
      series_intro: raw.series_intro || raw.description, episode_cnt: raw.episode_cnt || raw.series_episode_info && raw.series_episode_info.episode_cnt,
      tags: raw.tags || raw.category_list,
    });
    if (!item) fail('UPSTREAM_CHANGED', '红果详情字段已变化');
    const vids = Array.isArray(raw.vid_list) ? raw.vid_list.map(String) : [];
    if (!vids.length || vids.some(v => !/^(?:\d{1,30}|v1_[A-Za-z0-9_-]{8,120})$/.test(v)) || new Set(vids).size !== vids.length) fail('UPSTREAM_CHANGED', '红果分集列表无效');
    const accessibleRaw = raw.accessible_episode_cnt, accessible = accessibleRaw != null && /^\d+$/.test(String(accessibleRaw)) ? Math.min(Number(accessibleRaw), vids.length) : null;
    const episodes = vids.map((vid, i) => {
      const ep = { id: vid, index: i + 1, episodeNumber: i + 1, label: '第' + (i + 1) + '集' };
      if (accessible != null && i >= accessible) { ep.locked = true; ep.lockReason = '官网未开放公开播放'; }
      return ep;
    });
    item.episodeCount = episodes.length; item.totalEpisodes = episodes.length;
    item.playlists = [{ id: 'main', label: '正片', kind: 'main', episodes }];
    cache['detail:' + sid] = { value: item, expires: Date.now() + 30000 };
    return item;
  }
  function findVideoPlayerInfo(root) {
    const seen = new Set(), stack = [root];
    while (stack.length) {
      const value = stack.pop();
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      if (value.video_player_info && typeof value.video_player_info === 'object') {
        const info = value.video_player_info;
        const url = info.main_url || info.mainUrl || info.video_url || info.play_url || '';
        if (url) return { info, url };
      }
      const direct = value.main_url || value.mainUrl || value.video_url || value.play_url;
      if (typeof direct === 'string' && (direct.startsWith('https://') || direct.startsWith('http://'))) return { info: value, url: direct };
      for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push(child);
    }
    return null;
  }
  async function getOfficialEpisodeUrl(sid, episode, ctx) {
    const first = Number(episode.index) === 1;
    const path = '/player/' + encodeURIComponent(sid) + (first ? '' : '/' + encodeURIComponent(episode.id));
    const html = await getText(path, ctx);
    let router;
    try { router = readRouterData(html); } catch (_) { router = null; }
    const found = router && findVideoPlayerInfo(router);
    let candidate = found && found.url || '';
    if (!candidate) {
      const patterns = [/<video[^>]*src=["']([^"']+)["']/i];
      for (const pattern of patterns) { const match = html.match(pattern); if (match) { candidate = match[1]; break; } }
    }
    const url = isAllowedMediaUrl(candidate);
    return url ? { url, info: found && found.info || {} } : null;
  }
  function normalizeMediaCandidate(value) {
    if (value == null) return '';
    let raw = String(value).trim();
    if (!raw) return '';
    raw = raw.replace(/^["']|["']$/g, '')
      .split('\\/').join('/')
      .split('\\u002f').join('/')
      .split('\\u002F').join('/')
      .replace(/&amp;/g, '&')
      .replace(/\\u0026/gi, '&');
    if (raw.startsWith('//')) raw = 'https:' + raw;
    if (/^https%3a%2f%2f/i.test(raw)) {
      try { raw = decodeURIComponent(raw); } catch (_) {}
    }
    // main_url 是带签名参数的 CDN 直链，允许从字段文本中提取完整 HTTPS URL。
    const match = raw.match(/https:\/\/[^\s"'<>{}]+/i);
    if (match) raw = match[0].replace(/[),;]+$/, '');
    if (/^https:\/\//i.test(raw)) return isAllowedMediaUrl(raw);
    if ((raw[0] === '{' || raw[0] === '[') && raw.length < 20000) {
      try { return extractFallbackUrl(JSON.parse(raw)); } catch (_) {}
    }
    return '';
  }
  function extractFallbackUrl(payload) {
    const seen = new Set(), stack = [payload];
    while (stack.length) {
      const value = stack.pop();
      if (typeof value === 'string') {
        const direct = normalizeMediaCandidate(value);
        if (direct) return direct;
        const normalized = value.split('\\/').join('/').split('\\u002f').join('/');
        const match = normalized.match(/https?:\/\/[^\s"'<>]+|\/\/[^\s"'<>]+/i);
        if (match) {
          const extracted = normalizeMediaCandidate(match[0]);
          if (extracted) return extracted;
        }
        continue;
      }
      if (!value || typeof value !== 'object' || seen.has(value)) continue;
      seen.add(value);
      const keys = ['main_url', 'mainUrl', 'video_url', 'videoUrl', 'play_url', 'playUrl', 'url', 'src', 'uri', 'play_addr', 'playAddr'];
      for (const key of keys) {
        const candidate = value[key];
        if (typeof candidate === 'string') {
          const url = normalizeMediaCandidate(candidate);
          if (url) return url;
        } else if (candidate && typeof candidate === 'object') stack.push(candidate);
      }
      for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push(child);
    }
    return '';
  }
  function isAllowedMediaUrl(value) {
    // 播放接口的 main_url 是官网服务端下发的真实 CDN 地址；
    // CDN 域名可能变化，不能再按旧的 MP4 域名白名单过滤。
    // 只接受 HTTPS，拒绝账号密码形式的 URL。
    return safeHttps(value);
  }
  function streamFormat(url) {
    const value = String(url || '');
    if (/\.m3u8(?:$|[?#])/i.test(value) || /(?:format|type)=m3u8(?:&|$)/i.test(value)) return 'hls';
    if (/\.mpd(?:$|[?#])/i.test(value)) return 'dash';
    return 'progressive';
  }
  function parseHomeCards(block) {
    const out = [], seen = Object.create(null);
    const source = String(block || '');
    const anchors = source.match(/<a\b(?=[^>]*href=["'][^"']*detail\?series_id=\d+[^"']*["'])[^>]*>[\s\S]*?<\/a>/gi) || [];
    for (const anchor of anchors) {
      const idMatch = anchor.match(/detail\?series_id=(\d+)/i);
      if (!idMatch || seen[idMatch[1]]) continue;
      let title = decodeHtml(anchor.replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/\s+/g, ' ')).trim();
      if (!title) {
        const alt = anchor.match(/(?:alt|title)=["']([^"']+)["']/i);
        title = alt ? decodeHtml(alt[1]).trim() : '';
      }
      title = title.replace(/^(?:全|更新至)\s*\d+集?/, '').trim();
      if (!title) continue;
      const item = { id: idMatch[1], title, type: 'short' };
      const img = anchor.match(/<(?:img|source)\b[^>]*(?:src|data-src|data-original)=["']([^"']+)["']/i);
      const cover = safeHttps(img && img[1] || '');
      if (cover) item.cover = cover;
      seen[item.id] = true;
      out.push(item);
    }
    return out;
  }
  function parseHomeSections(html) {
    const source = String(html || ''), names = [
      { marker: '热播短剧', id: 'rank:hot-drama', title: '红果热播榜', layout: 'banner' },
      { marker: '热播真人剧', id: 'real-drama', title: '真人剧', layout: 'row' },
      { marker: '热播漫剧', id: 'comic-drama', title: '漫剧', layout: 'row' },
      { marker: '热播AI剧', id: 'ai-drama', title: 'AI剧', layout: 'row' },
    ];
    const sections = [];
    for (let i = 0; i < names.length; i++) {
      const start = source.indexOf(names[i].marker);
      if (start < 0) continue;
      let end = source.length;
      for (let j = i + 1; j < names.length; j++) {
        const next = source.indexOf(names[j].marker, start + names[i].marker.length);
        if (next >= 0 && next < end) end = next;
      }
      const items = parseHomeCards(source.slice(start, end));
      if (items.length) sections.push({ id: names[i].id, title: names[i].title, layout: names[i].layout, imageAspect: 'portrait', items: items.slice(0, 20), more: true });
    }
    if (!sections.length) {
      const items = parseHomeCards(source);
      if (items.length) sections.push({ id: 'rank:hot-drama', title: '红果热播推荐', layout: 'row', imageAspect: 'portrait', items: items.slice(0, 30), more: true });
    }
    return sections;
  }
  return {
    home: {
      async getSections(params, ctx) {
        const jobs = [browseCategory('hot-drama', 1, '', ctx).catch(() => null), ...TYPES.map(t => browseCategory(t.id, 1, '', ctx).catch(() => null))];
        const results = await Promise.all(jobs), sections = [];
        if (results[0] && results[0].items.length) sections.push({ id: 'rank:hot-drama', title: '红果热播榜', layout: 'banner', imageAspect: 'portrait', items: results[0].items.slice(0, 10), more: true });
        TYPES.forEach((t, i) => { const r = results[i + 1]; if (r && r.items.length) sections.push({ id: t.id, title: t.label, layout: 'row', imageAspect: 'portrait', items: r.items, more: true }); });
        if (!sections.length) {
          const html = await getText('/', ctx);
          sections.push(...parseHomeSections(html));
        }
        if (!sections.length) fail('UPSTREAM_ERROR', '红果首页暂时没有内容：分类数据与首页卡片均未解析成功');
        return { items: sections, next: null };
      },
      async listSection(params, ctx) {
        const id = String(params && params.sectionId || '');
        if (id.indexOf('rank:') === 0) return browseCategory(id.slice(5), pageOf(params && params.cursor), '', ctx);
        return browseCategory(id, pageOf(params && params.cursor), '', ctx);
      },
    },
    catalog: {
      getCategories() { return [...TYPES.map(x => ({ id: x.id, label: x.label })), { id: 'rankings', label: '排行榜', children: RANKS.map(x => ({ id: x.id, label: x.label })) }]; },
      async list(params, ctx) {
        const id = String(params && params.categoryId || 'real-drama');
        if (id === 'rankings') return browseCategory('hot-drama', pageOf(params && params.cursor), '', ctx);
        if (id.indexOf('rank:') === 0) return browseCategory(id.slice(5), pageOf(params && params.cursor), '', ctx);
        const parts = id.split('/');
        return browseCategory(parts[0], pageOf(params && params.cursor), parts[1] || '', ctx);
      },
    },
    search: { async search(params, ctx) { return searchOfficial(params && params.query, params && params.cursor, ctx); } },
    media: {
      async getDetail(params, ctx) {
        const id = String(params && params.id || '').trim();
        if (!/^\d{6,30}$/.test(id)) fail('INVALID_ARGUMENT', '红果作品 ID 无效');
        return loadDetail(id, ctx);
      },
      async resolvePlayback(params, ctx) {
        const sid = String(params && params.mediaId || '').trim(), vid = String(params && params.episodeId || '').trim();
        if (!/^\d{6,30}$/.test(sid) || !/^(?:\d{1,30}|v1_[A-Za-z0-9_-]{8,120})$/.test(vid)) fail('INVALID_ARGUMENT', '红果作品或分集 ID 无效');
        const detail = await loadDetail(sid, ctx), episode = detail.playlists[0].episodes.find(x => x.id === vid);
        if (!episode) fail('NOT_FOUND', '这集不属于当前作品');
        if (episode.locked) fail('CONTENT_LOCKED', '官网未开放这一集的公开播放');
        let url = '';
        let playerInfo = null;
        const diagnostics = [];
        try {
          const official = await getOfficialEpisodeUrl(sid, episode, ctx);
          if (official) { url = official.url; playerInfo = official.info; }
          else diagnostics.push('官网播放页已返回，但未找到受支持的公开视频地址（可能字段变化或 CDN 域名变化）');
        } catch (error) {
          diagnostics.push('官网播放页请求/解析失败：' + String(error && error.message || error).slice(0, 180));
        }
        if (!url) {
          try {
            const response = await postJson('/api/video/protected/fallback-play-info', { item_id: vid }, ctx);
            if (!response || !response.ok) {
              diagnostics.push('备用取流接口 HTTP ' + String(response && response.status || '无响应'));
            } else if (!response.data || typeof response.data !== 'object') {
              diagnostics.push('备用取流接口返回非 JSON 对象');
            } else {
              const status = response.data.base_resp && response.data.base_resp.StatusCode != null
                ? Number(response.data.base_resp.StatusCode)
                : response.data.code == null ? 0 : Number(response.data.code);
              if (status !== 0) diagnostics.push('备用接口业务码 ' + String(status) + '：' + String(response.data.message || response.data.msg || response.data.base_resp && response.data.base_resp.StatusMessage || '无说明').slice(0, 120));
              else {
                url = extractFallbackUrl(response.data);
                if (!url) {
                  const main = response.data.main_url;
                  const mainType = main === null ? 'null' : Array.isArray(main) ? 'array' : typeof main;
                  const mainPreview = typeof main === 'string' ? main.slice(0, 180).replace(/([?&](?:token|auth_key|sign|signature)=)[^&]*/ig, '$1[已隐藏]') : '';
                  const mainLength = typeof main === 'string' ? main.length : 0;
                  const mainKeys = main && typeof main === 'object' ? Object.keys(main).slice(0, 12).join(',') : '';
                  diagnostics.push('备用接口业务成功，但 main_url 无法解析；类型：' + mainType + '；字符串长度：' + mainLength + (mainPreview ? '；内容开头（凭证已脱敏）：' + mainPreview : '') + (mainKeys ? '；对象字段：' + mainKeys : '') + '；顶层字段：' + Object.keys(response.data).slice(0, 16).join(','));
                }
              }
            }
          } catch (error) {
            diagnostics.push('备用取流接口请求失败：' + String(error && error.message || error).slice(0, 180));
          }
        }
        if (!url) fail('CONTENT_LOCKED', '红果取流失败（' + diagnostics.join('；') + '）。请把这条完整错误日志发给我。');

        const format = streamFormat(url);
        if (format === 'dash') fail('UNSUPPORTED_FORMAT', '红果返回 DASH 流，当前 HGhub 源仅配置了 HLS/直连播放');
        const streams = [{ url, kind: 'media', format, label: format === 'hls' ? '官网 HLS 流' : '官网视频流', headers: { 'User-Agent': UA, Referer: SITE + '/' } }];
        const out = { streams };
        const expires = Number(playerInfo && (playerInfo.url_expire || playerInfo.ur_expire || playerInfo.expire_time || playerInfo.expireTime) || 0);
        if (Number.isFinite(expires) && expires > 0) out.expiresAt = expires > 1e12 ? expires : expires * 1000;
        return out;
      },
      matchUrl(params) {
        try {
          const u = new URL(String(params && params.url || ''));
          if (u.hostname.toLowerCase().replace(/^www\./, '') !== 'hongguoduanju.com') return null;
          const sid = u.searchParams.get('series_id') || (u.pathname.match(/^\/player\/(\d+)/) || [])[1];
          if (!/^\d{6,30}$/.test(String(sid || ''))) return null;
          const m = u.pathname.match(/^\/player\/\d+\/([A-Za-z0-9_-]+)/);
          return m ? { mediaId: String(sid), episodeId: m[1] } : { mediaId: String(sid) };
        } catch (_) { return null; }
      },
    },
  };
}
