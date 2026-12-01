export const meta = {
  id: 'dyttzy.source',
  name: '电影天堂资源',
  version: '1.0.2',
  mature: true,
  protocol: 1,
  kind: 'source',
  description:
    '电影天堂资源（dyttzy.tv）采集接口单文件数据源：首页分区、电影/剧集/综艺/动漫分类树、关键词搜索、详情与 m3u8 直连播放；8.5 万条片库，父栏目按子栏目顺序走通全部条目；只有分享页的条目改走外部打开。',
  timeouts: { read: 20, playback: 25 },
  // 分流域名（vip.dytt-* / svip.dyttplay1 / play.dyttzyv）对裸请求很敏感，
  // 站点自己的播放页是从 www.dyttzy.tv 发起的，带上同源 Referer 与浏览器 UA 再试。
  defaultHeaders: {
    Referer: 'https://www.dyttzy.tv/',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  },
};

const REFERER = 'https://www.dyttzy.tv/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 站点自己的接口与同源备份，两者返回一致。
const APIS = [
  'https://caiji.dyttzyapi.com/api.php/provide/vod/',
  'https://api.dyttcj.com/api.php/provide/vod/',
];

// 这个站没有需要藏的栏目（体育类一条都没有），全站原样给出，成人栏目在树里，
// 所以 meta.mature 为 true。以后要藏某个栏目，把编号加进来即可，条目会同时被过滤。
const HIDDEN_TYPES = new Set([]);

// 首页每屏取一个体量够大的叶子栏目，栏目名读接口的 class 表，不在源码里写死。
const HOME_TYPES = ['36', '13', '11', '25', '29'];
const TODAY_HOURS = '24';

const TREE_TTL_MS = 30 * 60 * 1000;

const norm = s => (typeof s === 'string' ? s : '');

// 类型判定：先看叶子，再看父栏目（type_id_1 是父栏目编号）。
const LEAF_TYPE = { 20: 'documentary', 34: 'movie', 36: 'series', 37: 'anime' };
const PARENT_TYPE = { 1: 'movie', 2: 'series', 3: 'variety', 4: 'anime' };

function typeOf(row) {
  const leaf = LEAF_TYPE[Number(row.type_id)];
  if (leaf) return leaf;
  const parent = PARENT_TYPE[Number(row.type_id_1)] || PARENT_TYPE[Number(row.type_id)];
  if (parent) return parent;
  const name = norm(row.type_name) || norm(row.vod_class);
  if (/动漫|动画/.test(name)) return 'anime';
  if (/综艺/.test(name)) return 'variety';
  if (/纪录/.test(name)) return 'documentary';
  if (/剧/.test(name)) return 'series';
  if (/片|电影/.test(name)) return 'movie';
  return 'other';
}

function imageOf(raw) {
  const url = norm(raw).trim();
  if (!url) return '';
  if (url.startsWith('//')) return 'https:' + url;
  if (/^https?:\/\//i.test(url)) return url;
  return '';
}

function plainText(html) {
  return norm(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function visible(list, hidden) {
  if (!hidden || !hidden.size) return (list || []).slice();
  const out = [];
  for (const row of list || []) {
    if (hidden.has(String(row.type_id)) || hidden.has(String(row.type_id_1))) continue;
    out.push(row);
  }
  return out;
}

function episodeCountOf(row) {
  const urls = norm(row.vod_play_url);
  if (!urls) return 0;
  return (urls.split('$$$')[0] || '').split('#').filter(x => x.includes('$')).length;
}

function toItem(row) {
  const item = {
    id: String(row.vod_id),
    title: norm(row.vod_name).slice(0, 200),
    type: typeOf(row),
  };
  const cover = imageOf(row.vod_pic);
  if (cover) item.cover = cover;
  const tags = [];
  for (const raw of [row.type_name, row.vod_area, row.vod_lang]) {
    const t = norm(raw).trim();
    if (t && t.length <= 30 && !tags.includes(t)) tags.push(t);
  }
  if (tags.length) item.tags = tags;
  const score = Number(row.vod_score);
  if (Number.isFinite(score) && score > 0 && score <= 10) item.score = score;
  const year = Number(norm(row.vod_year).replace(/[^\d]/g, '').slice(0, 4));
  if (Number.isFinite(year) && year > 1900 && year < 2100) item.year = year;
  const total = episodeCountOf(row);
  if (total > 1) {
    item.type = 'series';
    item.episodeCount = total;
  }
  const remarks = norm(row.vod_remarks);
  if (remarks) item.badge = remarks.slice(0, 8);
  const desc = plainText(row.vod_blurb) || plainText(row.vod_content);
  if (desc) item.description = desc.slice(0, 400);
  return item;
}

// 这个站每条作品带两组播放地址：
//   dytt     → https://vip.dytt-xxx.com/share/<hash>   分享页，要过站点自己的解析
//   dyttm3u8 → https://vip.dytt-xxx.com/日期/编号_<hash前8位>/index.m3u8  直连清单
// 两组内容相同，直连那组能直接播；只有分享页的条目退化成「外部打开」，由用户在浏览器里走解析。
function isDirect(url) {
  return /\.m3u8(\?|$)/i.test(url);
}

function parsePlaylists(row) {
  const froms = norm(row.vod_play_from).split('$$$').filter(Boolean);
  const groups = norm(row.vod_play_url).split('$$$');
  const playlists = [];
  groups.forEach((group, gi) => {
    const episodes = [];
    group.split('#').forEach((entry, ei) => {
      const text = entry.trim();
      if (!text) return;
      const at = text.indexOf('$');
      const label = at > 0 ? text.slice(0, at) : String(ei + 1);
      const url = at > 0 ? text.slice(at + 1) : text;
      if (!/^https?:\/\//i.test(url)) return;
      episodes.push({ id: `p${gi}e${episodes.length}`, index: episodes.length + 1, label: label.trim() || String(ei + 1), url });
    });
    if (!episodes.length) return;
    const direct = isDirect(episodes[0].url);
    const flag = norm(froms[gi]);
    playlists.push({
      id: `p${gi}`,
      label: direct ? 'm3u8直连' : flag.includes('m3u8') ? 'M3U8' : '分享页',
      kind: direct ? 'main' : 'other',
      episodes,
    });
  });
  // 直连组排前面，宿主默认选第一个播放列表。
  playlists.sort((a, b) => (a.kind === 'main' ? 0 : 1) - (b.kind === 'main' ? 0 : 1));
  // 排序后重编 id，保证播放列表编号与分集编号前缀一致（p0 / p0e3）。
  playlists.forEach((p, i) => {
    p.id = `p${i}`;
    p.episodes.forEach((e, j) => {
      e.id = `p${i}e${j}`;
      e.index = j + 1;
    });
  });
  return playlists;
}

// 探测清单能不能取到：返回 { ok, url, note }。只用来诊断与找真正的清单地址，
// 除了「明确 403/404」不拿它拦播放——本机探不通不等于客户端播不了。
// 站点的 dytt 组是 /share/<hash>，播放器配置里标成 ps=0（直接播放），也就是它很可能是
// 302 到真正的清单；那就顺着跳转把最终清单地址捞出来，比照抄导出里那条推导出来的路径更可靠。
async function probeManifest(hg, url, ctx, maxBytes) {
  try {
    const res = await hg.http.fetch({
      url,
      responseType: 'text',
      headers: { Referer: REFERER, 'User-Agent': UA },
      timeoutMs: 8000,
      retry: 0,
      maxBytes: maxBytes || 256 * 1024,
      signal: ctx.signal,
    });
    const body = norm(res.data);
    const finalUrl = norm(res.url) || url;
    const isManifest = body.trimStart().startsWith('#EXTM3U');
    if (res.ok && isManifest) {
      return { ok: true, url: /\.m3u8/i.test(finalUrl) ? finalUrl : url, note: `HTTP ${res.status} 直出清单`, status: res.status };
    }
    if (res.ok && /\.m3u8/i.test(finalUrl)) {
      return { ok: true, url: finalUrl, note: `HTTP ${res.status} 跳到清单`, status: res.status };
    }
    const region = /region has been denied/i.test(body);
    return {
      ok: false,
      status: res.status,
      note: `HTTP ${res.status}${region ? ' 地域封锁(region denied)' : body ? ' ' + body.replace(/\s+/g, ' ').slice(0, 48) : ''}`,
    };
  } catch (error) {
    if (error && error.code === 'CANCELLED') throw error;
    return { ok: false, status: 0, note: error && error.code ? error.code : String(error).slice(0, 48) };
  }
}

export default hg => {
  let tree = null;
  const hidden = new Set(HIDDEN_TYPES);

  async function call(query, ctx) {
    let lastError = null;
    for (let i = 0; i < APIS.length; i++) {
      try {
        const res = await hg.http.fetch({
          url: APIS[i],
          query,
          responseType: 'json',
          headers: { Accept: 'application/json' },
          timeoutMs: 15000,
          // 这个站一条作品能挂上千集，分集地址全塞在 play_url 里，一页 20 条最重见过 526 KB；
          // 默认 2 MiB 上限撞上「整页都是千集短剧」时会直接失败，给到 6 MiB。
          maxBytes: 6 * 1024 * 1024,
          retry: i === 0 ? 1 : 0,
          signal: ctx.signal,
          cache: { ttlSec: 180, staleIfErrorSec: 900 },
        });
        if (!res.ok) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', `电影天堂采集接口返回 ${res.status}`);
          continue;
        }
        const data = res.data;
        if (!data || typeof data !== 'object' || !Array.isArray(data.list)) {
          lastError = new hg.PluginError('UPSTREAM_CHANGED', '电影天堂采集接口返回结构已变化');
          continue;
        }
        if (Number(data.code) !== 1) {
          lastError = new hg.PluginError('UPSTREAM_ERROR', norm(data.msg) || '电影天堂采集接口拒绝了请求');
          continue;
        }
        return data;
      } catch (error) {
        if (error && error.code === 'CANCELLED') throw error;
        lastError = error;
      }
    }
    throw lastError || new hg.PluginError('UPSTREAM_ERROR', '电影天堂采集接口不可用');
  }

  // 栏目树。父栏目一条都不挂（电影片/综艺片/动漫片自身都是 0，连续剧只有 1 条），
  // 数据全在叶子上，所以父栏目浏览要按子栏目顺序走，见 list()。
  async function loadTree(ctx) {
    if (tree && Date.now() - tree.at < TREE_TTL_MS) return tree;
    const data = await call({ ac: 'list', pg: 1 }, ctx);
    const classes = Array.isArray(data.class) ? data.class : [];
    if (!classes.length) throw new hg.PluginError('UPSTREAM_CHANGED', '采集接口未返回栏目表');
    const labels = {};
    const pidOf = {};
    const kids = {};
    for (const c of classes) {
      const id = String(c.type_id);
      const parent = String(c.type_pid);
      labels[id] = norm(c.type_name);
      pidOf[id] = parent;
      if (parent === '0' || hidden.has(id) || hidden.has(parent)) continue;
      (kids[parent] = kids[parent] || []).push(id);
    }
    const tops = classes
      .filter(c => String(c.type_pid) === '0' && !hidden.has(String(c.type_id)))
      .map(c => String(c.type_id));
    tree = { at: Date.now(), labels, pidOf, kids, tops: tops.filter(id => !hidden.has(id)) };
    return tree;
  }

  function pageOf(data) {
    const page = Number(data.page) || 1;
    const pageCount = Number(data.pagecount) || 1;
    const items = visible(data.list, hidden).map(toItem);
    const out = { items };
    if (page < pageCount && items.length) out.next = String(page + 1);
    return out;
  }

  const cursorPage = cursor => {
    const n = Number(cursor);
    return Number.isInteger(n) && n > 0 ? n : 1;
  };

  async function detailRow(id, ctx) {
    const data = await call({ ac: 'detail', ids: id }, ctx);
    const list = data.list || [];
    const found = list.find(r => String(r.vod_id) === id) || list[0];
    if (!found) throw new hg.PluginError('NOT_FOUND', '作品不存在');
    return found;
  }

  return {
    home: {
      async getSections(params, ctx) {
        const t = await loadTree(ctx);
        const labelOf = id => t.labels[id] || '';

        const wanted = HOME_TYPES.filter(id => !hidden.has(id) && labelOf(id));
        const [today, ...rows] = await Promise.all([
          call({ ac: 'detail', h: TODAY_HOURS, pg: 1 }, ctx).catch(() => null),
          ...wanted.map(id => call({ ac: 'detail', t: id, pg: 1 }, ctx).catch(() => null)),
        ]);

        const sections = [];
        const todayItems = today ? visible(today.list, hidden).map(toItem) : [];
        if (todayItems.length) {
          sections.push({ id: 'today', title: '今日更新', layout: 'row', items: todayItems, more: true });
        }
        rows.forEach((data, i) => {
          if (!data) return;
          const items = visible(data.list, hidden).map(toItem);
          if (!items.length) return;
          sections.push({ id: `t${wanted[i]}`, title: labelOf(wanted[i]), layout: 'row', items, more: true });
        });
        if (!sections.length) {
          const latest = await call({ ac: 'detail', pg: 1 }, ctx);
          sections.push({ id: 'latest', title: '最新更新', layout: 'row', items: visible(latest.list, hidden).map(toItem), more: true });
        }
        return { items: sections, next: null };
      },

      async listSection(params, ctx) {
        const id = String(params.sectionId || '');
        const pg = cursorPage(params.cursor);
        if (id === 'today') return pageOf(await call({ ac: 'detail', h: TODAY_HOURS, pg }, ctx));
        if (id === 'latest') return pageOf(await call({ ac: 'detail', pg }, ctx));
        const m = id.match(/^t(\d+)$/);
        if (!m) throw new hg.PluginError('INVALID_ARGUMENT', '未知的首页分区');
        return pageOf(await call({ ac: 'detail', t: m[1], pg }, ctx));
      },
    },

    catalog: {
      async getCategories(params, ctx) {
        const t = await loadTree(ctx);
        const out = [{ id: 'all', label: '最新更新' }];
        for (const id of t.tops) {
          if (hidden.has(id)) continue;
          const label = t.labels[id];
          if (!label) continue;
          const kids = (t.kids[id] || []).filter(k => !hidden.has(k) && t.labels[k]);
          if (!kids.length) {
            out.push({ id, label });
            continue;
          }
          out.push({ id, label, children: kids.map(k => ({ id: k, label: t.labels[k] })) });
        }
        return out;
      },

      async list(params, ctx) {
        const id = String(params.categoryId || '').trim() || 'all';
        if (id === 'all') return pageOf(await call({ ac: 'detail', pg: cursorPage(params.cursor) }, ctx));
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '分类 ID 不合法');

        const t = await loadTree(ctx);
        if (hidden.has(id) || hidden.has(t.pidOf[id] || '')) {
          throw new hg.PluginError('INVALID_ARGUMENT', '这个分类不提供');
        }

        const kids = (t.kids[id] || []).filter(k => !hidden.has(k));
        if (!kids.length) {
          return pageOf(await call({ ac: 'detail', t: id, pg: cursorPage(params.cursor) }, ctx));
        }

        // 父栏目：按子栏目顺序走。游标记「第几个子栏目:第几页」，一个子栏目翻完自动接下一个，
        // 全程不并发、不重排，保证翻页稳定且能走完全部条目。
        let idx = 0;
        let pg = 1;
        const m = norm(params.cursor).match(/^c(\d+):(\d+)$/);
        if (m) {
          idx = Number(m[1]);
          pg = Number(m[2]);
        }
        if (idx >= kids.length) return { items: [], next: null };

        const data = await call({ ac: 'detail', t: kids[idx], pg }, ctx);
        const page = Number(data.page) || 1;
        const pageCount = Number(data.pagecount) || 1;
        const items = visible(data.list, hidden).map(toItem);
        const out = { items };
        if (page < pageCount) out.next = `c${idx}:${page + 1}`;
        else if (idx + 1 < kids.length) out.next = `c${idx + 1}:1`;
        return out;
      },
    },

    search: {
      async search(params, ctx) {
        const query = norm(params.query).trim();
        if (!query) return { items: [], next: null };
        return pageOf(await call({ ac: 'detail', wd: query, pg: cursorPage(params.cursor) }, ctx));
      },
    },

    media: {
      async getDetail(params, ctx) {
        const id = String(params.id || params.mediaId || '').trim();
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        const row = await detailRow(id, ctx);
        const detail = toItem(row);
        const playlists = parsePlaylists(row);
        if (!playlists.length) throw new hg.PluginError('CONTENT_LOCKED', '该作品暂无可用播放地址');
        detail.playlists = playlists;
        const total = playlists[0].episodes.length;
        if (total > 1) {
          detail.type = 'series';
          detail.episodeCount = total;
          detail.totalEpisodes = total;
        }
        const people = [];
        if (norm(row.vod_director)) people.push({ name: norm(row.vod_director), role: '导演' });
        if (norm(row.vod_actor)) {
          for (const name of norm(row.vod_actor).split(/[,，、\/]/).map(s => s.trim()).filter(Boolean).slice(0, 8)) {
            people.push({ name, role: '演员' });
          }
        }
        if (people.length) detail.people = people;
        return detail;
      },

      async resolvePlayback(params, ctx) {
        const id = String(params.mediaId || params.id || '').trim();
        if (!/^\d+$/.test(id)) throw new hg.PluginError('INVALID_ARGUMENT', '作品 ID 不合法');
        // 分集地址逐集存放，站点整季换源时会整体改写，所以不复用详情缓存。
        const row = await detailRow(id, ctx);
        const playlists = parsePlaylists(row);
        if (!playlists.length) throw new hg.PluginError('CONTENT_LOCKED', '该作品暂无可用播放地址');
        const playlist = playlists.find(p => p.id === params.playlistId) || playlists[0];

        const wanted = norm(params.episodeId);
        let pos = playlist.episodes.findIndex(e => e.id === wanted);
        if (pos < 0) {
          const tail = wanted.match(/(\d+)$/);
          const n = tail ? Number(tail[1]) : NaN;
          if (Number.isInteger(n) && n >= 1 && n <= playlist.episodes.length) pos = n - 1;
        }
        if (pos < 0) pos = 0;
        const episode = playlist.episodes[pos];

        // 分享页那组是站点自己的播放页，应用内没有对应解析器，交给系统浏览器打开；
        // 外部打开不转发请求头，所以不带 headers。
        if (!isDirect(episode.url)) {
          return {
            streams: [
              {
                url: episode.url,
                kind: 'external',
                label: `${episode.label} · 分享页`,
                external: { app: '浏览器', mime: 'text/html' },
              },
            ],
          };
        }

        // 这个站的导出一共两组：dyttm3u8 是推导出来的清单路径，dytt 是 /share/<hash>。
        // 先探推导路径，不通再探分享页（它常常 302 到真正的清单），谁能出清单用谁。
        const direct = await probeManifest(hg, episode.url, ctx);
        let target = null;
        let via = 'direct';
        if (direct.ok) {
          target = direct.url;
        } else {
          const shareIdx = playlists.findIndex(p => p.id !== playlist.id && /\/share\//.test(p.episodes[pos] && p.episodes[pos].url));
          const shareUrl = shareIdx >= 0 && playlists[shareIdx].episodes[pos] ? playlists[shareIdx].episodes[pos].url : '';
          const shared = shareUrl ? await probeManifest(hg, shareUrl, ctx, 512 * 1024) : null;
          if (shared && shared.ok) {
            target = shared.url;
            via = 'share';
          } else {
            // 两条都不通才把原因抛出去，让宿主直接把话说明白；超时一类的不拦播放。
            hg.log.warn('视频清单取不到', {
              direct: episode.url,
              directNote: direct.note,
              share: shareUrl,
              shareNote: shared ? shared.note : '无分享页',
              via,
            });
            const hard = [direct, shared].filter(x => x && (x.status === 403 || x.status === 404));
            if (hard.length === 2) {
              const region = /region denied/.test(direct.note) || (shared && /region denied/.test(shared.note));
              throw new hg.PluginError(
                'UPSTREAM_ERROR',
                region
                  ? '视频域名返回 403 地域封锁（The region has been denied），当前网络取不到这个站的播放地址'
                  : `视频清单取不到：直连 ${direct.note}；分享页 ${shared ? shared.note : '无'}`,
              );
            }
          }
        }

        const stream = {
          url: target || episode.url,
          kind: 'media',
          format: 'hls',
          label: episode.label,
          headers: { Referer: REFERER, 'User-Agent': UA },
        };
        return { streams: [stream] };
      },
    },
  };
};
