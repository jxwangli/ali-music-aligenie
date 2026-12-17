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
        if (it && typeof it === "object") out[String(it.name || "")] = String(it.value == null ? "" : it.value);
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
    var a = parseSlots(req.slots);
    for (var k in a) merged[k] = a[k];
    var intent = req.intent || {};
    var b = parseSlots(intent.slots);
    for (var k2 in b) merged[k2] = b[k2];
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

  function cleanQuery(q) {
    var s = String(q || "").trim();
    // 去掉常见前缀与标点，保留核心歌名/歌手
    s = s.replace(/^(请)?(帮我|给我)?(播放|点播|来一首|放一首|我想听|我要听|听)/, "");
    s = s.replace(/^播放歌曲/, "");
    s = s.replace(/^(一首|一首歌|歌曲|音乐)/, "");
    s = s.replace(/[，。！？、,.!?"'“”‘’\s]+$/g, "").trim();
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
  async function hpost(ctx, url, bodyObj) {
    var init = { method: 'POST', headers: ctx.hostHeaders, body: JSON.stringify(bodyObj) };
    var r = await ctx.fetch(url, init);
    var data = (r && typeof r.json === 'function') ? await r.json()
      : (r && r.body ? JSON.parse(r.body) : {});
    return { ok: !r || r.status == null || (r.status >= 200 && r.status < 300), data: data || {} };
  }

  // 在线搜歌（LXMusic 引擎，走 jsplugin 跨插件路由）
  async function onlineSearch(ctx, keyword, limit) {
    var data = await hpost(ctx, ctx.host + '/api/v1/jsplugin/lxmusic/api/search', {
      keyword: keyword, source_id: ctx.cfg.onlineSource || 'wy', type: 'song', page: 1
    });
    var list = (data.data && data.data.data && data.data.data.list) || [];
    if (!list.length) return [];
    return list.slice(0, limit || 1).map(function (item) {
      return {
        title: item.title || item.name || keyword,
        artist: item.singer || item.artist || '',
        album: item.album || '',
        cover_url: item.cover_url || item.artwork || item.pic || '',
        duration: Number(item.duration) || 0,
        quality: pickQuality(item, ctx.cfg.onlineQuality || '320k'),
        _raw: item
      };
    });
  }

  // 把在线曲目注册为宿主 remote 歌曲，返回带 id 的曲目（播放走宿主 /play，自带 Range）
  async function importRemote(ctx, picked) {
    var payload = picked.map(function (s) {
      return {
        title: s.title, artist: s.artist, album: s.album,
        cover_url: s.cover_url, duration: s.duration,
        url: '', // remote 曲目 URL 由宿主按 source_data 重解析，此处留空
        dedup_key: (ctx.cfg.onlineSource || 'wy') + ':' + (s._raw && (s._raw.id || s._raw.songid) || s.title),
        plugin_entry_path: 'lxmusic',
        source_data: JSON.stringify(s._raw || {}),
        type: 'remote'
      };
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

  // ---------- Songloft 生命周期（运行时全局 songloft 由宿主注入） ----------
  var _handler = null;

  async function onInit() {
    // 在线搜歌兜底默认关闭，需显式开启（依赖 LXMusic 插件已安装并登录）
    var cfg = {
      defaultReply: "好的", notFoundReply: "没有找到这首歌",
      enableOnlineSearch: false, onlineSource: "wy", onlineQuality: "320k"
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
      }
    } catch (e) {}
    _handler = createHandler(songloft, cfg);
    songloft.log.info("aligenie-voice init ok; callback=/api/v1/jsplugin/aligenie-voice/callback");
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
    if (p === "/config") {
      if (method === "GET") {
        var c = (_handler && _handler.ctx.cfg) || {};
        return jsonRes({
          enableOnlineSearch: !!c.enableOnlineSearch,
          onlineSource: c.onlineSource || "wy",
          onlineQuality: c.onlineQuality || "320k",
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
          if (patch.onlineSource) cfgNow.onlineSource = String(patch.onlineSource);
          if (patch.onlineQuality) cfgNow.onlineQuality = String(patch.onlineQuality);
          if (patch.notFoundReply) cfgNow.notFoundReply = String(patch.notFoundReply);
          await songloft.storage.set("config", cfgNow);
          return jsonRes({ success: true, config: {
            enableOnlineSearch: !!cfgNow.enableOnlineSearch,
            onlineSource: cfgNow.onlineSource || "wy",
            onlineQuality: cfgNow.onlineQuality || "320k"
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
