/*
 * 天猫精灵语音点播插件（AliGenie 自定义技能 webhook）
 * ------------------------------------------------------------------
 * 协议层：AliGenie 回调 JSON <-> Songloft 本地曲库
 * 入口：  /api/v1/jsplugin/aligenie-voice/callback  （publicPaths 免 JWT）
 *
 * 设计要点：
 *  1. 同一份代码既能在 Songloft QuickJS 沙箱运行（挂 globalThis.onInit 等），
 *     也能在 Node 里 require 出来做协议层验证（UMD 包装）。
 *  2. 协议处理是纯函数（protocol.*），依赖通过 ctx 注入，便于测试。
 *  3. 音频 URL 用局域网地址 + 宿主 /api/v1/songs/{id}/play（自带 Range），
 *     音箱与宿主同网段即可直连拉流，无需公网。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;              // Node / 测试环境
  } else {
    root.__aligenie = api;
    root.onInit = api.onInit;          // QuickJS 宿主环境
    root.onDeinit = api.onDeinit;
    root.onHTTPRequest = api.onHTTPRequest;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------- 意图集合（与独立版 ali_music/core/aligenie.py 一致） ----------
  var INTENT_PLAY  = ["play", "play_music", "播放", "播放歌曲", "播放音乐", "playmusic", "PlayMusic"];
  var INTENT_NEXT  = {"next":1,"next_track":"下一首","下一首":1,"下一曲":1,"切歌":1,"Next":1};
  var INTENT_PREV  = {"prev":1,"previous":1,"上一首":1,"上一曲":1,"Previous":1};
  var INTENT_PAUSE = {"pause":1,"暂停":1,"Pause":1};
  var INTENT_STOP  = {"stop":1,"停止": "停止", "停止播放":1,"Stop":1};
  var INTENT_VOLUME= {"volume":1,"音量":1,"SetVolume":1,"set_volume":1};

  // ---------- 纯函数：槽位/意图/查询解析 ----------
  // slots 可能是 dict 或 list，且可能嵌在 request.slots 或 request.intent.slots
  function parseSlots(raw) {
    var out = {};
    if (!raw) return out;
    if (Array.isArray(raw)) {
      for (var i = 0; i < raw.length; i++) {
        var it = raw[i];
        if (!it || typeof it !== "object") continue;
        // 官方 slotEntities: { intentParameterName, standardValue, originalValue, slotName }
        // 兼容旧格式: { name, value }
        var key = it.intentParameterName || it.name || it.slotName || "";
        var val = it.standardValue != null ? it.standardValue
          : (it.originalValue != null ? it.originalValue
          : (it.value != null ? it.value : ""));
        if (key) out[String(key)] = String(val);
      }
    } else if (typeof raw === "object") {
      for (var k in raw) {
        if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
        var v = raw[k];
        out[k] = (v && typeof v === "object") ? String(v.value == null ? "" : v.value) : String(v);
      }
    }
    return out;
  }

  function collectSlots(req) {
    var merged = {};
    // 官方真实回调字段：slotEntities（顶层）；兼容 slots / intent.slots
    var sources = [req.slotEntities, req.slots, (req.intent || {}).slots];
    for (var s = 0; s < sources.length; s++) {
      var parsed = parseSlots(sources[s]);
      for (var k in parsed) merged[k] = parsed[k];
    }
    return merged;
  }

  function intentName(payload) {
    var req = payload.request || payload;
    var intent = req.intent || {};
    return String(intent.name || req.intentName || req.type || "");
  }

  function queryFrom(payload, slots) {
    var req = payload.request || payload;
    var qkeys = ["query", "utterance", "text", "userQuery"];
    for (var i = 0; i < qkeys.length; i++) {
      if (req[qkeys[i]]) return String(req[qkeys[i]]);
    }
    var skeys = ["song", "music", "name", "keyword", "songName", "query"];
    for (var j = 0; j < skeys.length; j++) {
      if (slots[skeys[j]]) return String(slots[skeys[j]]);
    }
    return "";
  }

  // 从原话里抠歌名：支持唤醒词/调用词前缀 + 任意动词短语。
  // 核心思路：优先取"动词后面的内容"，而不是只剥离固定前缀——
  // 这样即使原话是「天猫精灵 我的曲库 播放七里香」也能拿到「七里香」。
  function cleanQuery(q) {
    var s = String(q || "").trim();
    // 1) 去唤醒词
    s = s.replace(/^(天猫精灵|小爱同学|你好.?精灵)[，,。\s]*/, "");
    // 2) 动词锚点：取第一个播放类动词之后的内容（调用词前缀自然被丢掉）。
    //    只取第一个、不取最后一个——否则以动词字开头的歌名会被吃掉
    //    （「我想听听海」取最后一个「听」→「海」，错误；取第一个→「听海」，正确）。
    var verbs = /(播放歌曲|播放音乐|点播|播放|来一首|放一首|我想听|我要听|听一首|听歌|听|放)/;
    var m = verbs.exec(s);
    if (m) s = s.slice(m.index + m[0].length);
    // 3) 去掉残留的调用词/量词/连接词（若动词前有独立调用词且动词未命中）
    s = s.replace(/^(我的曲库|本地音乐|私人歌单|小曲库|家藏音乐|我的音乐|一首歌|一首|歌曲|音乐)/, "");
    // 4) 去尾部标点与语气词
    s = s.replace(/[，。！？、,.!?"'“”‘’\s]+$/g, "").trim();
    s = s.replace(/(吧|呀|啊|哦|呗)$/, "").trim();
    return s;
  }

  function buildResponse(reply, resultType, actions) {
    return {
      returnCode: "0",
      returnErrorSolution: "",
      returnMessage: "",
      returnValue: {
        reply: reply,
        resultType: resultType || "RESULT_VOICE",
        executeCode: "SUCCESS",
        msgInfo: "",
        actions: actions || [{ name: "tts", type: "tts", content: { tts: reply } }]
      }
    };
  }

  function inSet(name, arr) { return arr.indexOf(name) >= 0; }

  // ---------- 在线搜歌兜底（照搬 songloft-miot-helper 小爱语音助手的宿主 API 链路） ----------
  // 与音箱品牌无关：LXMusic 搜歌 / remote 入库都是 Songloft 宿主通用 HTTP API，
  // 带宿主 token 任意插件可调用。这里只是把"入口=AliGenie回调、出口=RESULT_MUSIC"
  // 接到同一条"搜歌->入库->拿id"链路上。
  function pickQuality(item, target) {
    var types = item && item.types;
    if (!Array.isArray(types) || !types.length) return target || '128k';
    var avail = types.map(function (t) { return t.type || t.quality || t; });
    if (target && avail.indexOf(target) >= 0) return target;
    var ladder = ['master', 'flac24bit', 'flac', '320k', '192k', '128k'];
    for (var i = 0; i < ladder.length; i++) {
      if (avail.indexOf(ladder[i]) >= 0) return ladder[i];
    }
    return avail[0] || target || '128k';
  }

  async function hget(ctx, url) {
    var r = await ctx.fetch(url, { method: 'GET', headers: ctx.hostHeaders });
    var t = (r && r.body != null && typeof r.json !== 'function') ? r.body : null;
    var data = (r && typeof r.json === 'function') ? await r.json() : (t ? JSON.parse(t) : {});
    return { ok: !r || r.status == null || (r.status >= 200 && r.status < 300), data: data || {} };
  }
  async function hpost(ctx, url, bodyObj, extraHeaders) {
    var headers = Object.assign({}, ctx.hostHeaders, extraHeaders || {});
    var init = { method: 'POST', headers: headers, body: JSON.stringify(bodyObj) };
    var r = await ctx.fetch(url, init);
    var data = (r && typeof r.json === 'function') ? await r.json()
      : (r && r.body ? JSON.parse(r.body) : {});
    return { ok: !r || r.status == null || (r.status >= 200 && r.status < 300), data: data || {} };
  }

  // ---------- 在线搜歌：统一搜索源（只有一个引擎） ----------
  // 用户只维护一份搜索源列表：onlineSources = [{id,name,url,token,enabled}]。
  // 每条源都按官方 topone 契约调用；返回结果带 source_data 就 plugin 入库，
  // 带 url 就直链入库。旧配置里的 lxmusic/ytdlp/custom 在加载时迁移成一条默认源，
  // 不再作为用户可见的“在线引擎”。

  // 统一的搜索结果归一化：兼容 {results} / {data.list} / {data:{...}} / 直接数组 / 带 url 的单条
  function normalizeResults(data, keyword) {
    var d = data || {};
    var list = d.results || (d.data && d.data.list) || (Array.isArray(d) ? d : null);
    if (!list) {
      // 单条对象（lx-bridge / ytdlp topone：{code,msg,data:{...}} 或 {url,title,...}）
      var one = (d.data && typeof d.data === 'object' && !Array.isArray(d.data)) ? d.data : d;
      if (one && (one.url || one.title || one.name || one.source_data)) list = [one];
    }
    if (!Array.isArray(list) || !list.length) return [];
    return list.map(function (item) {
      return {
        title: item.title || item.name || keyword,
        artist: item.artist || item.singer || '',
        album: item.album || '',
        cover_url: item.cover_url || item.artwork || item.pic || '',
        duration: Number(item.duration) || 0,
        quality: item.quality || pickQuality(item, ''),
        source_data: item.source_data || null,   // 宿主解析直链的凭证（对象/字符串）
        url: item.url || '',                     // 纯直链（ytdlp / 自建服务 / lx-bridge）
        plugin_entry_path: item.plugin_entry_path || item.pluginEntryPath || '' // 官方 topone 直接给出入库插件标识
      };
    });
  }

  // 按官方 topone 返回结果自动决定入库形态：有 source_data 走 plugin，有 url 走直链。
  function importModeFor(picked) {
    if (picked) {
      if (picked.source_data) return 'plugin';
      if (picked.url) return 'url';
    }
    return 'plugin';
  }

  // 统一搜索源配置结构：id / name / url / token / enabled
  function normalizeSources(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.filter(function (s) {
      return s && typeof s === 'object' && (s.url || '').trim();
    }).map(function (s, i) {
      return {
        id: String(s.id || ('src_' + (i + 1))),
        name: String(s.name || s.id || ('源' + (i + 1))),
        url: String(s.url).trim(),
        token: String(s.token || '').trim(),
        enabled: s.enabled !== false,
        pluginPath: String(s.pluginPath || '').trim()
      };
    });
  }

  // 当前生效的搜索源列表（顺序=优先级）。只有一个来源：本插件配置。
  function activeSources(ctx) {
    return (ctx.cfg.onlineSources || []).filter(function (s) {
      return s && s.enabled !== false && (s.url || '').trim();
    });
  }

  // 官方 topone 契约：POST {keyword, quality, source_id?, page?, page_size?} -> {code,msg,data}
  // 第一次带 X-Songloft-Resolve-Url:false（优先拿 source_data）；若源不支持、返回空，
  // 再不带该头重试一次拿直链。这样用户不需要选“入库模式”。
  function sourceHeaders(ctx, source, preferSourceData) {
    var headers = Object.assign({}, ctx.hostHeaders, { 'X-Fetch-Timeout-Ms': '6000' });
    if (preferSourceData) headers['X-Songloft-Resolve-Url'] = 'false';
    var token = String((source && source.token) || '').trim();
    if (token) headers.Authorization = token.indexOf('Bearer ') === 0 ? token : 'Bearer ' + token;
    return headers;
  }

  async function searchOne(ctx, source, keyword, limit, preferSourceData) {
    var url = String(source.url || '').trim();
    if (!url) return [];
    if (url.charAt(0) === '/') url = ctx.host + url;
    var body = {
      keyword: keyword,
      quality: ctx.cfg.onlineQuality || '320k',
      source_id: ctx.cfg.onlineSource || 'wy',
      page: 1,
      page_size: limit || 1
    };
    var data = await hpost(ctx, url, body, sourceHeaders(ctx, source, preferSourceData));
    return normalizeResults(data.data, keyword);
  }

  async function onlineSearch(ctx, keyword, limit) {
    var sources = activeSources(ctx);
    for (var i = 0; i < sources.length; i++) {
      var list = await searchOne(ctx, sources[i], keyword, limit, true);
      if (!list.length) list = await searchOne(ctx, sources[i], keyword, limit, false);
      if (list.length) return list.slice(0, limit || 1);
    }
    return [];
  }

  // 把在线曲目注册为宿主 remote 歌曲，返回带 id 的曲目（播放走宿主 /play，自带 Range）
  // 两种入库形态（Songloft RemoteSongInput 二选一，已核实源码）：
  //   plugin 模式 —— plugin_entry_path + source_data（宿主按 source_data 调插件解析直链）
  //   url 模式    —— 纯 url 直链（宿主直接拉流 + 透明缓存，零插件）
  async function importRemote(ctx, picked) {
    var payload = picked.map(function (s) {
      var base = {
        title: s.title, artist: s.artist, album: s.album,
        cover_url: s.cover_url, duration: s.duration
      };
      var mode = importModeFor(s);
      if (mode === 'url') {
        // 纯直链入库：不填 plugin_entry_path / source_data，宿主直接拉 url
        base.url = s.url;
        base.dedup_key = ':' + (s.url || s.title);
        return base;
      }
      // plugin 模式：source_data 原样透传，稳定 id 来自 songmid/musicId/hash/copyrightId
      var sd = s.source_data || {};
      var stable = sd.songInfo && (sd.songInfo.songmid || sd.songInfo.musicId ||
        sd.songInfo.hash || sd.songInfo.copyrightId) || sd.id || s.title;
      base.dedup_key = ':' + stable;
      // 官方 topone 结果自带 plugin_entry_path；兼容旧配置里迁移过来的 pluginPath
      base.plugin_entry_path = s.plugin_entry_path || s.pluginPath || ctx.cfg.onlinePluginPath || 'songloft';
      base.source_data = typeof sd === 'string' ? sd : JSON.stringify(sd);
      return base;
    });
    var res = await hpost(ctx, ctx.host + '/api/v1/songs/remote', payload);
    var songs = (res.data && res.data.songs) || [];
    // 宿主返回带 id 的对象；若 mock/旧版只回传原样，补本地递增 id
    for (var i = 0; i < songs.length; i++) {
      if (songs[i].id == null) songs[i].id = 900000 + i;
    }
    return songs;
  }

  // 依赖注入的上下文：ctx = { songloft, cfg, transport, fetch }
  async function handleAliGenie(payload, ctx) {
    var sf = ctx.songloft;
    var cfg = ctx.cfg || {};
    var req = payload && payload.request ? payload.request : (payload || {});
    var name = intentName(payload || {});
    var slots = collectSlots(req);
    var query = queryFrom(payload || {}, slots);
    var defaultReply = cfg.defaultReply || "好的";
    var notFound = cfg.notFoundReply || "没有找到这首歌";

    songloftLog(ctx, "info", "intent=" + name + " query=" + query + " slots=" + JSON.stringify(slots));

    // 播放控制类意图
    var transportTargets = {
      next: ["next", "next_track", "下一首", "切歌", "Next"],
      prev: ["prev", "previous", "上一首", "Previous"],
      pause: ["pause", "暂停", "Pause"],
      stop: ["stop", "停止", "Stop"]
    };
    for (var key in transportTargets) {
      if (inSet(name, transportTargets[key])) {
        var ok = ctx.transport ? await ctx.transport(key) : true;
        var label = { next: "下一首", prev: "上一首", pause: "已暂停", stop: "已停止" }[key];
        return buildResponse(ok ? label : "播放控制失败");
      }
    }

    // 音量
    if (inSet(name, ["volume", "音量", "SetVolume"])) {
      var raw = slots.volume || query;
      var digits = String(raw == null ? "" : raw).replace(/[^\d]/g, "");
      if (!digits) return buildResponse("请告诉我音量数值");
      var vok = ctx.transport ? await ctx.transport("volume", parseInt(digits, 10)) : true;
      return buildResponse(vok ? ("音量已调到" + digits) : "音量设置失败");
    }

    // 点播（或任意带查询的兜底）
    if (inSet(name, INTENT_PLAY) || query) {
      var keyword = cleanQuery(query) || cleanQuery(name);
      if (!keyword) return buildResponse("请告诉我歌名");
      var songs = await sf.songs.search(keyword);
      var source = "local";
      // 本地未命中：启用在线兜底时，照搬小爱语音助手链路（搜歌->入库->拿id）
      if ((!songs || !songs.length) && ctx.cfg.enableOnlineSearch) {
        songloftLog(ctx, "info", "local miss, online search: " + keyword);
        try {
          if (!(await ctx.ensureHost())) throw new Error("host unavailable");
          var picked = await onlineSearch(ctx, keyword, 1);
          if (picked.length) {
            var imported = await importRemote(ctx, picked);
            if (imported.length) { songs = imported; source = "online"; }
          }
        } catch (e) {
          songloftLog(ctx, "warn", "online fallback failed: " + e);
        }
      }
      if (!songs || !songs.length) return buildResponse(notFound);
      var song = songs[0];
      var url = await buildMusicUrl(song, ctx);
      var music = {
        name: song.title || keyword,
        artist: song.artist || "未知歌手",
        album: song.album || "",
        url: url,
        coverUrl: song.cover_url || ""
      };
      var actions = [{
        name: "music",
        type: "music",
        content: { music: [music] }
      }];
      // 尽力把宿主播放器切到该曲目（失败不影响返回）
      if (ctx.transport) {
        try { await ctx.transport("play", song.id); } catch (e) { songloftLog(ctx, "warn", "transport play failed: " + e); }
      }
      songloftLog(ctx, "info", "play source=" + source + " songId=" + song.id + " title=" + music.name);
      return buildResponse(defaultReply + "：" + music.name, "RESULT_MUSIC", actions);
    }

    return buildResponse("我没听懂，你可以说播放歌曲加歌名");
  }

  // 构造音箱可直连的音频 URL：局域网地址 + 宿主播放端点（自带 Range）
  async function buildMusicUrl(song, ctx) {
    var sf = ctx.songloft;
    var token = await sf.plugin.getToken();
    var base = "";
    if (ctx.cfg && ctx.cfg.publicBaseUrl) {
      base = ctx.cfg.publicBaseUrl;
    } else {
      var addrs = await sf.plugin.getNetworkAddresses();
      if (addrs && addrs.length) base = addrs[0];
      else base = await sf.plugin.getHostUrl();
    }
    base = String(base).replace(/\/+$/, "");
    return base + "/api/v1/songs/" + song.id + "/play?access_token=" + encodeURIComponent(token);
  }

  function songloftLog(ctx, level, msg) {
    try {
      var log = ctx.songloft && ctx.songloft.log;
      if (log && typeof log[level] === "function") log[level](msg);
    } catch (e) {}
  }

  function jsonRes(obj, status) {
    return {
      statusCode: status || 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(obj)
    };
  }
  function textRes(text, status) {
    return {
      statusCode: status || 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      body: text
    };
  }
  // ---------- 默认 transport：通过宿主 media-players API 控制播放 ----------
  async function defaultTransport(action, value, ctx) {
    var sf = ctx.songloft;
    var host = String(await sf.plugin.getHostUrl()).replace(/\/+$/, "");
    var token = await sf.plugin.getToken();
    var headers = { "Authorization": "Bearer " + token, "Content-Type": "application/json" };
    if (action === "play") {
      // 点播由返回的 music URL 驱动，这里仅记录；不强行接管队列
      return true;
    }
    // 找到第一个可用设备
    var listResp = await fetch(host + "/api/v1/media-players", { headers: headers });
    var list = typeof listResp.json === "function" ? await listResp.json() : JSON.parse(listResp.body);
    var devices = (list && list.devices) || [];
    var target = null;
    for (var i = 0; i < devices.length; i++) {
      if (devices[i].available) { target = devices[i]; break; }
    }
    if (!target) return false;
    var actionMap = { next: "next", prev: "previous", pause: "pause", stop: "stop" };
    var body = { action: actionMap[action] || action };
    if (action === "volume" && typeof value === "number") {
      body = { action: "set_volume", volume: Math.max(0, Math.min(1, value / 100)) };
    }
    var resp = await fetch(host + "/api/v1/media-players/" + encodeURIComponent(target.id) + "/actions", {
      method: "POST", headers: headers, body: JSON.stringify(body)
    });
    return resp.status === 204 || resp.status === 200;
  }

  // ---------- 工厂：注入依赖，返回 handler ----------
  function createHandler(songloft, cfg, transportOverride, fetchOverride) {
    var ctx = {
      songloft: songloft,
      cfg: cfg || {},
      fetch: fetchOverride || (typeof fetch === "function" ? fetch : null),
      host: "",
      hostHeaders: {}
    };
    ctx.transport = transportOverride || function (action, value) {
      return defaultTransport(action, value, ctx);
    };
    // 懒初始化宿主地址与鉴权头（onInit 时异步取）
    ctx.ensureHost = async function () {
      if (ctx.host) return true;
      try {
        ctx.host = String(await songloft.plugin.getHostUrl()).replace(/\/+$/, "");
        var token = await songloft.plugin.getToken();
        ctx.hostHeaders = { "Authorization": "Bearer " + token, "Content-Type": "application/json" };
        return true;
      } catch (e) {
        songloftLog(ctx, "warn", "ensureHost failed: " + e);
        return false;
      }
    };
    return {
      ctx: ctx,
      handle: function (payload) { return handleAliGenie(payload, ctx); },
      protocol: {
        parseSlots: parseSlots,
        collectSlots: collectSlots,
        intentName: intentName,
        queryFrom: queryFrom,
        cleanQuery: cleanQuery,
        buildResponse: buildResponse
      }
    };
  }

  // 旧配置没有 onlineSources 时，把原先的 provider/path 转成一条默认搜索源。
  // 只做一次性兼容迁移：对外不再有“在线引擎”概念。
  function legacySources(saved) {
    if (Array.isArray(saved.onlineSources)) return normalizeSources(saved.onlineSources);
    var provider = String(saved.onlineProvider || 'lxmusic');
    var path = String(saved.onlineSearchPath || '').trim();
    if (provider === 'ytdlp') {
      return [{ id: 'legacy_ytdlp', name: 'yt-dlp（兼容旧配置）',
        url: path || '/api/v1/jsplugin/ytdlp/api/search/topone', token: '', enabled: true, pluginPath: '' }];
    }
    if (provider === 'custom' && path) {
      return [{ id: 'legacy_custom', name: '自定义源（兼容旧配置）',
        url: path, token: '', enabled: true, pluginPath: String(saved.onlinePluginPath || '').trim() }];
    }
    if (provider === 'lxmusic' || !saved.onlineProvider) {
      return [{ id: 'legacy_lxmusic', name: 'LXMusic（兼容旧配置）',
        url: '/api/v1/jsplugin/lxmusic/api/search', token: '', enabled: true, pluginPath: 'lxmusic' }];
    }
    // 旧 miot 模式无法静态还原（它依赖另一个插件的运行态配置），留空让用户在页面里重新加源。
    return [];
  }

  // ---------- Songloft 生命周期（运行时全局 songloft 由宿主注入） ----------
  var _handler = null;

  async function onInit() {
    // 在线搜歌兜底默认关闭，需显式开启；只有一份搜索源列表，没有 provider 选项。
    var cfg = {
      defaultReply: "好的", notFoundReply: "没有找到这首歌",
      enableOnlineSearch: false, onlineSource: "wy", onlineQuality: "320k",
      onlineSources: []
    };
    try {
      var saved = await songloft.storage.get("config");
      if (saved && typeof saved === "object") {
        if (saved.defaultReply) cfg.defaultReply = saved.defaultReply;
        if (saved.notFoundReply) cfg.notFoundReply = saved.notFoundReply;
        if (saved.publicBaseUrl) cfg.publicBaseUrl = saved.publicBaseUrl;
        if (typeof saved.enableOnlineSearch === "boolean") cfg.enableOnlineSearch = saved.enableOnlineSearch;
        if (saved.onlineSource) cfg.onlineSource = saved.onlineSource;
        if (saved.onlineQuality) cfg.onlineQuality = saved.onlineQuality;
        if (saved.onlinePluginPath) cfg.onlinePluginPath = saved.onlinePluginPath;
        cfg.onlineSources = legacySources(saved);
      }
    } catch (e) {}
    _handler = createHandler(songloft, cfg);
    songloft.log.info("aligenie-voice init ok; sources=" + cfg.onlineSources.length + "; callback=/api/v1/jsplugin/aligenie-voice/callback");
  }

  function onDeinit() {
    songloft.log.info("aligenie-voice deinit");
    _handler = null;
  }

  async function onHTTPRequest(req) {
    var p = req.path || "/";
    var method = (req.method || "GET").toUpperCase();

    if (p === "/" || p === "") {
      return textRes("AliGenie voice plugin. POST /callback for skill webhook.");
    }
    if (p === "/health") {
      return jsonRes({ ok: true, plugin: "aligenie-voice", ready: !!_handler });
    }
    if (p === "/setup") {
      if (method !== "GET") return textRes("GET required", 405);
      // 配置页由宿主托管的 static/index.html 提供（从客户端插件管理进入，
      // 宿主注入 SongloftPlugin，免手填 token）。旧 /setup 链接重定向过去。
      return {
        statusCode: 302,
        headers: { "Location": "/api/v1/jsplugin/aligenie-voice/static/", "Cache-Control": "no-store" },
        body: ""
      };
    }
    // 自动检测常见音源插件：能按 topone 搜到歌就认为是可用源。
    // 只探测固定候选路径，不暴露宿主 token，不写入配置，返回给页面点选添加。
    if (p === "/search-providers/detect") {
      if (method !== "POST") return textRes("POST required", 405);
      var dbody = {};
      if (req.body && String(req.body).trim()) {
        try {
          dbody = typeof req.body === "string" ? JSON.parse(req.body) : JSON.parse(String(req.body));
        } catch (e) {
          return jsonRes({ success: false, error: "invalid json" }, 400);
        }
      }
      var keyword = String(dbody.keyword || "晴天").trim() || "晴天";
      var ctxD = (_handler && _handler.ctx) || {};
      if (typeof ctxD.ensureHost === "function") await ctxD.ensureHost();
      var candidates = [
        { id: "lxmusic", name: "LXMusic", url: "/api/v1/jsplugin/lxmusic/api/search", pluginPath: "lxmusic" },
        { id: "ytdlp", name: "yt-dlp", url: "/api/v1/jsplugin/ytdlp/api/search/topone", pluginPath: "" }
      ];
      var detected = [];
      for (var di = 0; di < candidates.length; di++) {
        var cand = candidates[di];
        try {
          var dlist = await searchOne(ctxD, cand, keyword, 1, true);
          if (!dlist.length) dlist = await searchOne(ctxD, cand, keyword, 1, false);
          if (dlist.length) {
            detected.push({
              id: "detected_" + cand.id,
              name: cand.name,
              url: cand.url,
              token: "",
              enabled: true,
              pluginPath: cand.pluginPath,
              count: dlist.length,
              first: { title: dlist[0].title, artist: dlist[0].artist }
            });
          }
        } catch (e) {}
      }
      return jsonRes({ success: true, data: { sources: detected } });
    }

    // 单源测试：不暴露宿主 token，只回命中数量与首条元数据
    if (p === "/search-providers/test") {
      if (method !== "POST") return textRes("POST required", 405);
      var tbody;
      try {
        tbody = typeof req.body === "string" ? JSON.parse(req.body) : JSON.parse(String(req.body));
      } catch (e) {
        return jsonRes({ success: false, error: "invalid json" }, 400);
      }
      var cfgT = (_handler && _handler.ctx.cfg) || {};
      var found = null;
      var sid = String(tbody.source_id || "");
      if (sid) {
        var arr = cfgT.onlineSources || [];
        for (var ti = 0; ti < arr.length; ti++) {
          if (arr[ti].id === sid) { found = arr[ti]; break; }
        }
      }
      var turl = String(tbody.url || (found && found.url) || "").trim();
      if (!turl) return jsonRes({ success: false, error: "缺少搜索源 url" }, 400);
      var sourceT = {
        url: turl,
        token: String(tbody.token || (found && found.token) || "").trim(),
        pluginPath: found && found.pluginPath || ""
      };
      var keyword = String(tbody.keyword || "测试").trim();
      var ctxT = (_handler && _handler.ctx) || {};
      if (typeof ctxT.ensureHost === "function") await ctxT.ensureHost();
      var results = await searchOne(ctxT, sourceT, keyword, 1, true);
      if (!results.length) results = await searchOne(ctxT, sourceT, keyword, 1, false);
      return jsonRes({
        success: true,
        data: { count: results.length, first: results[0] || null }
      });
    }
    if (p === "/config") {
      if (method === "GET") {
        var c = (_handler && _handler.ctx.cfg) || {};
        return jsonRes({
          enableOnlineSearch: !!c.enableOnlineSearch,
          onlineQuality: c.onlineQuality || "320k",
          onlineSources: c.onlineSources || [],
          notFoundReply: c.notFoundReply || "没有找到这首歌"
        });
      }
      if (method === "POST") {
        var patch;
        try {
          patch = typeof req.body === "string" ? JSON.parse(req.body) : JSON.parse(String(req.body));
        } catch (e) {
          return jsonRes({ success: false, error: "invalid json" }, 400);
        }
        try {
          var cfgNow = (_handler && _handler.ctx.cfg) || {};
          if (typeof patch.enableOnlineSearch === "boolean") cfgNow.enableOnlineSearch = patch.enableOnlineSearch;
          if (patch.onlineQuality) cfgNow.onlineQuality = String(patch.onlineQuality);
          if (patch.notFoundReply) cfgNow.notFoundReply = String(patch.notFoundReply);
          if (Array.isArray(patch.onlineSources)) cfgNow.onlineSources = normalizeSources(patch.onlineSources);
          await songloft.storage.set("config", cfgNow);
          return jsonRes({ success: true, config: {
            enableOnlineSearch: !!cfgNow.enableOnlineSearch,
            onlineQuality: cfgNow.onlineQuality || "320k",
            onlineSources: cfgNow.onlineSources || [],
            notFoundReply: cfgNow.notFoundReply || "没有找到这首歌"
          } });
        } catch (e) {
          return jsonRes({ success: false, error: String(e) }, 500);
        }
      }
      return textRes("GET/POST required", 405);
    }
    if (p === "/callback") {
      if (method !== "POST") return textRes("POST required", 405);
      var payload;
      try {
        // Songloft 桥接给 JS 的 body 是字符串（二进制时宿主会 base64；JSON 为 UTF-8）
        payload = typeof req.body === "string" ? JSON.parse(req.body) : JSON.parse(String(req.body));
      } catch (e) {
        return jsonRes({ returnCode: "1", returnMessage: "invalid json: " + e }, 400);
      }
      try {
        var h = _handler || createHandler(songloft, {});
        var result = await h.handle(payload);
        return jsonRes(result);
      } catch (e) {
        songloft.log.error("callback error: " + e);
        return jsonRes({ returnCode: "1", returnMessage: String(e) }, 500);
      }
    }
    return textRes("Not Found", 404);
  }

  return {
    onInit: onInit,
    onDeinit: onDeinit,
    onHTTPRequest: onHTTPRequest,
    createHandler: createHandler,
    protocol: {
      parseSlots: parseSlots,
      collectSlots: collectSlots,
      intentName: intentName,
      queryFrom: queryFrom,
      cleanQuery: cleanQuery,
      buildResponse: buildResponse
    }
  };
});
