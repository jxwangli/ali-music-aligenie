/**
 * 本地 Mock Songloft 宿主 —— 用于在没有安装 Songloft 的情况下验证 aligenie-voice 插件协议层。
 * 提供与真实宿主同签名的 songloft.* API 桩，并在 Node vm 中加载插件 main.js。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

// 模拟曲库（对齐独立版 ali_music 的 4 首测试曲）
const MOCK_SONGS = [
  { id: 1, title: '七里香', artist: '周杰伦', album: '华语流行', file_path: '/music/周杰伦 - 七里香.wav', cover_url: '', duration: 240 },
  { id: 2, title: '江南', artist: '林俊杰', album: '华语流行', file_path: '/music/林俊杰 - 江南.wav', cover_url: '', duration: 260 },
  { id: 3, title: '海阔天空', artist: 'Beyond', album: '经典老歌', file_path: '/music/Beyond - 海阔天空.wav', cover_url: '', duration: 320 },
  { id: 4, title: '星空', artist: '钢琴曲', album: '轻音乐', file_path: '/music/钢琴曲 - 星空.wav', cover_url: '', duration: 180 }
];

const CALL_LOG = [];
const STORAGE = {};

function makeSongloft(opts) {
  opts = opts || {};
  var searchCalls = [];
  var transportCalls = [];
  return {
    __searchCalls: searchCalls,
    __transportCalls: transportCalls,
    log: {
      info: function (m) { CALL_LOG.push(['info', m]); },
      warn: function (m) { CALL_LOG.push(['warn', m]); },
      error: function (m) { CALL_LOG.push(['error', m]); }
    },
    storage: {
      get: async function (k) { return STORAGE[k] == null ? null : STORAGE[k]; },
      set: async function (k, v) { STORAGE[k] = v; },
      delete: async function (k) { delete STORAGE[k]; }
    },
    songs: {
      search: async function (q) {
        searchCalls.push(q);
        if (opts.searchThrows) throw new Error('search boom');
        var kw = String(q || '').toLowerCase();
        return MOCK_SONGS.filter(function (s) {
          return (s.title + ' ' + s.artist + ' ' + s.album).toLowerCase().indexOf(kw) >= 0;
        });
      },
      list: async function () { return MOCK_SONGS; },
      getById: async function (id) { return MOCK_SONGS.find(function (s) { return s.id === id; }) || null; }
    },
    plugin: {
      getToken: async function () { return 'MOCK_JWT_TOKEN_xxx.yyy.zzz'; },
      getHostUrl: async function () { return 'http://127.0.0.1:58091/songloft'; },
      getNetworkAddresses: async function () {
        return opts.noLan ? [] : ['http://192.168.20.173:58091/songloft'];
      }
    },
    __recordTransport: function (action, value) { transportCalls.push([action, value]); return true; }
  };
}

// 模拟在线曲库（LXMusic 返回），含本地没有的歌"晴天"
const MOCK_ONLINE = {
  '晴天': [
    { id: 'wy-song-001', name: '晴天', singer: '周杰伦', album: '叶惠美', duration: 269, types: [{ type: '320k' }, { type: '128k' }] }
  ],
  '孤勇者': [
    { id: 'wy-song-002', name: '孤勇者', singer: '陈奕迅', album: '孤勇者', duration: 252, types: [{ type: '320k' }] }
  ]
};

// 用真实 fetch 桩：模拟 media-players / lxmusic search / songs remote 端点
function makeFetch() {
  var remoteIdSeq = 900001;
  var registered = [];
  return async function (url, init) {
    CALL_LOG.push(['fetch', (init && init.method || 'GET') + ' ' + url + (init && init.body ? ' ' + init.body : '')]);
    var method = (init && init.method || 'GET');

    // LXMusic 跨插件搜歌
    if (url.indexOf('/api/v1/jsplugin/lxmusic/api/search') >= 0 && method === 'POST') {
      var body = {};
      try { body = JSON.parse(init.body || '{}'); } catch (e) {}
      var list = MOCK_ONLINE[body.keyword] || [];
      return { status: 200, json: async function () { return { data: { list: list } }; } };
    }

    // remote 歌曲入库：回带 id 的对象
    if (url.indexOf('/api/v1/songs/remote') >= 0 && method === 'POST') {
      var payload = [];
      try { payload = JSON.parse(init.body || '[]'); } catch (e) {}
      var out = payload.map(function (s) {
        var rec = Object.assign({}, s, { id: remoteIdSeq++ });
        registered.push(rec);
        return rec;
      });
      return { status: 200, json: async function () { return { songs: out }; } };
    }

    if (url.indexOf('/media-players/') >= 0 && /\/actions$/.test(url)) {
      return { status: 204 };
    }
    if (url.endsWith('/media-players')) {
      return { status: 200, json: async function () {
        return { devices: [{ id: 'dev-speaker-01', name: '客厅天猫精灵', type: 'speaker', available: true }] };
      } };
    }
    return { status: 404 };
  };
}

// 在 vm 中加载插件，返回 { onInit, onHTTPRequest, createHandler, protocol }
function loadPlugin(songloft) {
  var mainPath = path.join(__dirname, '..', 'main.js');
  if (!fs.existsSync(mainPath)) mainPath = path.join(__dirname, '..', 'src', 'main.js');
  var code = fs.readFileSync(mainPath, 'utf8');
  var sandbox = {
    songloft: songloft,
    fetch: makeFetch(),
    console: console,
    JSON: JSON,
    Math: Math,
    Date: Date,
    encodeURIComponent: encodeURIComponent,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    module: { exports: {} },
    exports: {}
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'main.js' });
  // UMD：Node vm 里 module.exports 被赋值
  var api = sandbox.module.exports;
  // 同时暴露全局生命周期（模拟挂载结果）
  api.__sandbox = sandbox;
  return api;
}

module.exports = {
  MOCK_SONGS: MOCK_SONGS,
  MOCK_ONLINE: MOCK_ONLINE,
  CALL_LOG: CALL_LOG,
  makeSongloft: makeSongloft,
  loadPlugin: loadPlugin,
  makeFetch: makeFetch
};
