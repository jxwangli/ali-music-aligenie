/**
 * 协议层验证脚本 —— 不依赖真实 Songloft，用 mock 宿主跑通 aligenie-voice 插件全链路。
 * 运行： node test/verify.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const mock = require('./mock-host');

var PASS = 0, FAIL = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(function () {
    PASS++; console.log('  [PASS] ' + name);
  }).catch(function (e) {
    FAIL++; console.log('  [FAIL] ' + name + ' -> ' + (e && e.message || e));
  });
}
function req(method, path, body) {
  return { method: method, path: path, headers: {}, body: body == null ? '' : (typeof body === 'string' ? body : JSON.stringify(body)), query: '' };
}

(async function main() {
  console.log('=== 天猫精灵语音点播插件 · 协议层验证 ===\n');

  // ---------- 1. 纯函数单测（协议解析） ----------
  console.log('[1] 协议解析纯函数');
  var P = mock.loadPlugin(mock.makeSongloft()).protocol;

  await check('slots=dict 在 intent 层：取到 value', function () {
    var s = P.collectSlots({ intent: { slots: { song: { value: '七里香' } } } });
    assert.strictEqual(s.song, '七里香');
  });
  await check('slots=list 在 request 层：按 name 取值', function () {
    var s = P.collectSlots({ slots: [{ name: 'volume', value: '30' }] });
    assert.strictEqual(s.volume, '30');
  });
  await check('两层 slots 合并：intent 覆盖 request', function () {
    var s = P.collectSlots({ slots: { song: { value: 'A' } }, intent: { slots: { song: { value: 'B' } } } });
    assert.strictEqual(s.song, 'B');
  });
  await check('intentName 全路径', function () {
    assert.strictEqual(P.intentName({ request: { intent: { name: 'play_music' } } }), 'play_music');
    assert.strictEqual(P.intentName({ request: { type: 'next' } }), 'next');
  });
  await check('queryFrom 槽位兜底', function () {
    assert.strictEqual(P.queryFrom({ request: {} }, { song: '海阔天空' }), '海阔天空');
  });
  await check('cleanQuery 去前缀', function () {
    assert.strictEqual(P.cleanQuery('播放歌曲 七里香'), '七里香');
    assert.strictEqual(P.cleanQuery('我想听海阔天空'), '海阔天空');
    assert.strictEqual(P.cleanQuery('来一首江南。'), '江南');
  });
  await check('官方 slotEntities：标准值归一化', function () {
    var s = P.collectSlots({ slotEntities: [
      { intentParameterName: 'song', standardValue: '七里香', originalValue: '七里香', slotName: 'song:song' }
    ] });
    assert.strictEqual(s.song, '七里香');
    var s2 = P.collectSlots({ slotEntities: [
      { intentParameterName: 'city', standardValue: '上海', originalValue: '魔都' }
    ] });
    assert.strictEqual(s2.city, '上海');
  });
  await check('官方 utterance 原话：带唤醒词/调用词抠歌名', function () {
    assert.strictEqual(P.cleanQuery(P.queryFrom({ utterance: '播放晴天', intentName: 'play_music', slotEntities: [] }, {})), '晴天');
    assert.strictEqual(P.cleanQuery(P.queryFrom({ utterance: '天猫精灵，我的曲库 播放七里香' }, {})), '七里香');
    assert.strictEqual(P.cleanQuery(P.queryFrom({ utterance: '小曲库 播放周杰伦的稻香' }, {})), '周杰伦的稻香');
    assert.strictEqual(P.cleanQuery(P.queryFrom({ utterance: '来一首海阔天空' }, {})), '海阔天空');
  });
  await check('动词字开头的歌名不被吃掉（取第一个动词）', function () {
    assert.strictEqual(P.cleanQuery('我想听听海'), '听海');
    assert.strictEqual(P.cleanQuery('播放听海'), '听海');
    assert.strictEqual(P.cleanQuery('点播放松'), '放松');
  });

  // ---------- 2. 生命周期 + HTTP 路由 ----------
  console.log('\n[2] 生命周期与路由');
  var sf = mock.makeSongloft();
  var api = mock.loadPlugin(sf);
  await api.onInit();
  await check('onInit 后 ready', function () {
    return api.onHTTPRequest(req('GET', '/health')).then(function (r) {
      assert.strictEqual(r.statusCode, 200);
      var j = JSON.parse(r.body);
      assert.strictEqual(j.ok, true);
      assert.strictEqual(j.ready, true);
    });
  });

  // ---------- 3. 点播全链路（核心） ----------
  console.log('\n[3] 点播全链路（回调 -> 搜歌 -> 音频URL -> RESULT_MUSIC）');

  async function playAndAssert(label, payload, expectTitle, expectId) {
    await check(label, function () {
      return api.onHTTPRequest(req('POST', '/callback', payload)).then(function (r) {
        assert.strictEqual(r.statusCode, 200, 'status 200');
        var j = JSON.parse(r.body);
        assert.strictEqual(j.returnCode, '0');
        var rv = j.returnValue;
        assert.strictEqual(rv.resultType, 'RESULT_MUSIC');
        var music = rv.actions[0].content.music[0];
        assert.strictEqual(music.name, expectTitle);
        assert.ok(music.url.indexOf('/api/v1/songs/' + expectId + '/play?access_token=') >= 0, 'audio url contains song id + token');
        assert.ok(music.url.indexOf('192.168.20.173') >= 0, 'audio url uses LAN address');
        assert.ok(music.url.indexOf('MOCK_JWT_TOKEN') >= 0, 'audio url has access_token');
      });
    });
  }

  await playAndAssert('播放七里香（slots dict @ intent）',
    { request: { type: 'IntentRequest', intent: { name: 'play_music', slots: { song: { value: '播放歌曲 七里香' } } } } },
    '七里香', 1);

  await playAndAssert('播放江南（slots list @ request）',
    { request: { intent: { name: 'play_music' }, slots: [{ name: 'song', value: '江南' }] } },
    '江南', 2);

  await playAndAssert('播放海阔天空（query 在 request 层）',
    { request: { query: '我想听海阔天空', intent: {} } },
    '海阔天空', 3);

  // 官方真实回调 body（取自 AliGenie 请求响应协议）：歌名没进任何实体，
  // slotEntities 为空，原话还带唤醒词+调用词前缀，仅靠 utterance 抠出「七里香」——
  // 证明"不固定、免导实体"：任意歌名说出口即可点播。
  await playAndAssert('官方 body：歌名未入实体+带调用词前缀，仅靠 utterance 点播七里香',
    {
      sessionId: 's-1', utterance: '天猫精灵，我的曲库 播放七里香',
      intentName: 'play_music', slotEntities: [],
      requestId: 'r-1', skillSession: { skillSessionId: 'ss-1', newSession: true }
    },
    '七里香', 1);

  await check('搜索调用记录了真实关键词', function () {
    var kwds = sf.__searchCalls;
    assert.ok(kwds.indexOf('七里香') >= 0, 'has 七里香: ' + JSON.stringify(kwds));
    assert.ok(kwds.indexOf('江南') >= 0, 'has 江南');
    assert.ok(kwds.indexOf('海阔天空') >= 0, 'has 海阔天空');
  });

  // ---------- 4. 播控意图 ----------
  console.log('\n[4] 播放控制意图');
  var sf2 = mock.makeSongloft();
  var api2 = mock.loadPlugin(sf2);
  await api2.onInit();

  await check('下一首', function () {
    return api2.onHTTPRequest(req('POST', '/callback', { request: { intent: { name: 'next', slots: {} } } })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.reply, '下一首');
    });
  });
  await check('音量调到30（list 格式）', function () {
    return api2.onHTTPRequest(req('POST', '/callback', { request: { intent: { name: 'volume' }, slots: [{ name: 'volume', value: '30' }] } })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.reply, '音量已调到30');
    });
  });

  // ---------- 5. 异常与边界 ----------
  console.log('\n[5] 异常与边界');
  await check('搜不到歌 -> 友好提示', function () {
    return api.onHTTPRequest(req('POST', '/callback', { request: { intent: { name: 'play_music', slots: { song: { value: '不存在的冷门歌曲XYZ' } } } } })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.reply, '没有找到这首歌');
      assert.strictEqual(j.returnValue.resultType, 'RESULT_VOICE');
    });
  });
  await check('非法 JSON -> 400', function () {
    return api.onHTTPRequest(req('POST', '/callback', '{bad json')).then(function (r) {
      assert.strictEqual(r.statusCode, 400);
    });
  });
  await check('GET /callback -> 405', function () {
    return api.onHTTPRequest(req('GET', '/callback')).then(function (r) {
      assert.strictEqual(r.statusCode, 405);
    });
  });
  await check('未知路径 -> 404', function () {
    return api.onHTTPRequest(req('GET', '/whatever')).then(function (r) {
      assert.strictEqual(r.statusCode, 404);
    });
  });

  // ---------- 6. 在线搜歌兜底（照搬小爱语音助手：本地未命中->在线搜->入库->播放） ----------
  console.log('\n[6] 在线搜歌兜底（LXMusic -> remote 入库）');

  // 新建一个开启在线兜底的 handler：先写 storage config，再 onInit 加载
  var sfOnline = mock.makeSongloft();
  await sfOnline.storage.set('config', {
    enableOnlineSearch: true, onlineSource: 'wy', onlineQuality: '320k'
  });
  var apiOnline = mock.loadPlugin(sfOnline);
  await apiOnline.onInit();
  var logBefore = mock.CALL_LOG.length;

  await check('在线兜底：本地无"晴天" -> 在线搜到并入库 -> RESULT_MUSIC', function () {
    return apiOnline.onHTTPRequest(req('POST', '/callback', {
      request: { intent: { name: 'play_music', slots: { song: { value: '晴天' } } } }
    })).then(function (r) {
      assert.strictEqual(r.statusCode, 200);
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.resultType, 'RESULT_MUSIC');
      var music = j.returnValue.actions[0].content.music[0];
      assert.strictEqual(music.name, '晴天');
      assert.strictEqual(music.artist, '周杰伦');
      assert.ok(music.url.indexOf('/api/v1/songs/900001/play?access_token=') >= 0, 'URL 用入库后的新 id 900001: ' + music.url);
    });
  });

  await check('链路确实走了 lxmusic search + songs/remote 两个宿主端点', function () {
    var recent = mock.CALL_LOG.slice(logBefore).map(function (e) { return e[1]; }).join(' | ');
    assert.ok(recent.indexOf('/api/v1/jsplugin/lxmusic/api/search') >= 0, 'called lxmusic search: ' + recent);
    assert.ok(recent.indexOf('/api/v1/songs/remote') >= 0, 'called remote import: ' + recent);
    assert.ok(recent.indexOf('"keyword":"晴天"') >= 0, 'search keyword 晴天: ' + recent);
  });

  await check('官方 topone 头：入库模式带 X-Songloft-Resolve-Url:false + 6s 超时 + Bearer', function () {
    var e = mock.CALL_LOG.slice(logBefore).find(function (e) {
      return e[1].indexOf('POST ') >= 0 && e[1].indexOf('/api/v1/jsplugin/lxmusic/api/search') >= 0;
    });
    assert.ok(e, 'has lxmusic search call');
    assert.strictEqual(e[2]['X-Songloft-Resolve-Url'], 'false');
    assert.strictEqual(e[2]['X-Fetch-Timeout-Ms'], '6000');
    assert.strictEqual(e[2]['Authorization'], 'Bearer MOCK_JWT_TOKEN_xxx.yyy.zzz');
  });

  await check('remote 入库字段符合真实契约（source_data 透传 / dedup_key 用 songmid / 无 type,url）', function () {
    var entries = mock.CALL_LOG.slice(logBefore).filter(function (e) {
      return e[1].indexOf('POST ') >= 0 && e[1].indexOf('/api/v1/songs/remote') >= 0;
    });
    assert.ok(entries.length >= 1, 'has remote import call');
    var payload = JSON.parse(entries[0][1].split(' ').slice(2).join(' '));
    var rec = payload[0];
    assert.strictEqual(rec.title, '晴天');
    assert.strictEqual(rec.artist, '周杰伦');
    assert.strictEqual(rec.cover_url, 'http://img/晴天.jpg');
    assert.strictEqual(rec.duration, 269);
    assert.strictEqual(rec.plugin_entry_path, 'lxmusic');
    // source_data 必须是搜索结果里的对象原样序列化，不是整条 item
    var sd = JSON.parse(rec.source_data);
    assert.strictEqual(sd.platform, 'wy');
    assert.strictEqual(sd.songInfo.songmid, '004Z8Ihr0JIu5s');
    assert.ok(!('title' in sd), 'source_data 不含 title（说明没塞整条 item）');
    // dedup_key 用稳定 id，格式 ":<songmid>"
    assert.strictEqual(rec.dedup_key, ':004Z8Ihr0JIu5s');
    // 真实契约没有 type / url 字段
    assert.ok(!('type' in rec), 'no type field');
    assert.ok(!('url' in rec), 'no url field');
  });

  await check('在线兜底关闭时：本地未命中仍返回友好提示（不误触发在线）', function () {
    var log1 = mock.CALL_LOG.length;
    return api.onHTTPRequest(req('POST', '/callback', {
      request: { intent: { name: 'play_music', slots: { song: { value: '晴天' } } } }
    })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.reply, '没有找到这首歌');
      var recent = mock.CALL_LOG.slice(log1).map(function (e) { return e[1]; }).join(' ');
      assert.ok(recent.indexOf('lxmusic/api/search') < 0, 'must not call online when disabled');
    });
  });

  await check('在线也无结果时：友好提示不崩', function () {
    return apiOnline.onHTTPRequest(req('POST', '/callback', {
      request: { intent: { name: 'play_music', slots: { song: { value: '网络上不存在的歌ABCXYZ' } } } }
    })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.reply, '没有找到这首歌');
      assert.strictEqual(j.returnValue.resultType, 'RESULT_VOICE');
    });
  });

  await check('第二首在线歌独立入库（id 递增、去重 key 带音源前缀）', function () {
    return apiOnline.onHTTPRequest(req('POST', '/callback', {
      request: { intent: { name: 'play_music', slots: { song: { value: '孤勇者' } } } }
    })).then(function (r) {
      var j = JSON.parse(r.body);
      var music = j.returnValue.actions[0].content.music[0];
      assert.strictEqual(music.name, '孤勇者');
      assert.ok(music.url.indexOf('/api/v1/songs/900002/play') >= 0, 'id 递增到 900002: ' + music.url);
    });
  });

  // ---------- 7. config 路由（运行时开关在线兜底） ----------
  console.log('\n[7] config 路由（运行时配置）');
  await check('GET /config 返回默认关闭状态', function () {
    return api2.onHTTPRequest(req('GET', '/config')).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(r.statusCode, 200);
      assert.strictEqual(j.enableOnlineSearch, false);
    });
  });
  await check('POST /config 开启在线兜底并持久化', function () {
    return api2.onHTTPRequest(req('POST', '/config', { enableOnlineSearch: true, onlineQuality: '128k' })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.success, true);
      assert.strictEqual(j.config.enableOnlineSearch, true);
      assert.strictEqual(j.config.onlineQuality, '128k');
    });
  });
  await check('POST /config 后同一 handler 立即生效', function () {
    return api2.onHTTPRequest(req('GET', '/config')).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.enableOnlineSearch, true);
      assert.strictEqual(j.onlineQuality, '128k');
    });
  });

  // ---------- 8. 统一在线搜索源（只有一个引擎） ----------
  console.log('\n[8] 统一在线搜索源');

  // 旧 provider 配置自动迁移成一条默认源，不再需要用户选引擎
  var sfMigYt = mock.makeSongloft();
  await sfMigYt.storage.set('config', { enableOnlineSearch: true, onlineProvider: 'ytdlp' });
  var apiMigYt = mock.loadPlugin(sfMigYt);
  await apiMigYt.onInit();
  var logMigYt = mock.CALL_LOG.length;

  await check('旧 ytdlp 配置自动迁移为一条搜索源', function () {
    return apiMigYt.onHTTPRequest(req('POST', '/callback', {
      request: { intent: { name: 'play_music', slots: { song: { value: '晴天' } } } }
    })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.resultType, 'RESULT_MUSIC');
      var recent = mock.CALL_LOG.slice(logMigYt).map(function (e) { return e[1]; }).join(' | ');
      assert.ok(recent.indexOf('/api/v1/jsplugin/ytdlp/api/search/topone') >= 0, '迁移到 ytdlp 源: ' + recent);
      assert.ok(recent.indexOf('/api/v1/jsplugin/miot/config') < 0, '不再读取 MIoT');
    });
  });

  // 多源：按列表顺序命中，跳过未命中与停用源，源 token 优先
  var CUSTOM_SELF = '/api/v1/jsplugin/selfsource/api/search';
  var sfSelf = mock.makeSongloft();
  await sfSelf.storage.set('config', {
    enableOnlineSearch: true,
    onlineSources: [
      { id: 's1', name: '空源', url: '/api/v1/jsplugin/miss/api/search', token: '', enabled: true },
      { id: 's2', name: '可用源', url: CUSTOM_SELF, token: 'SELF_TOKEN', enabled: true },
      { id: 's3', name: '停用源', url: CUSTOM_SELF, token: 'SHOULD_NOT_USE', enabled: false }
    ]
  });
  var apiSelf = mock.loadPlugin(sfSelf, { customPath: CUSTOM_SELF });
  await apiSelf.onInit();
  var logSelf = mock.CALL_LOG.length;

  await check('统一源列表：按序命中，跳过停用源，源 token 生效', function () {
    return apiSelf.onHTTPRequest(req('POST', '/callback', {
      request: { intent: { name: 'play_music', slots: { song: { value: '晴天' } } } }
    })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.resultType, 'RESULT_MUSIC');
      var recent = mock.CALL_LOG.slice(logSelf).map(function (e) { return e[1]; }).join(' | ');
      assert.ok(recent.indexOf('/api/v1/jsplugin/miss/api/search') >= 0, '试了第一个源: ' + recent);
      assert.ok(recent.indexOf(CUSTOM_SELF) >= 0, '命中第二个源: ' + recent);
      var hit = mock.CALL_LOG.slice(logSelf).find(function (e) {
        return e[1].indexOf(CUSTOM_SELF) >= 0 && e[1].indexOf('POST ') >= 0;
      });
      assert.ok(hit, 'has second source call');
      assert.strictEqual(hit[2]['Authorization'], 'Bearer SELF_TOKEN', '源 token 生效');
      var usedDisabled = mock.CALL_LOG.slice(logSelf).some(function (e) {
        return e[2] && e[2].Authorization === 'Bearer SHOULD_NOT_USE';
      });
      assert.ok(!usedDisabled, '停用源未被调用');
      var remote = mock.CALL_LOG.slice(logSelf).find(function (e) {
        return e[1].indexOf('/api/v1/songs/remote') >= 0 && e[1].indexOf('POST ') >= 0;
      });
      var rec = JSON.parse(remote[1].split(' ').slice(2).join(' '))[0];
      assert.strictEqual(rec.url, 'https://cdn.example.com/wy/晴天.m4a?sign=abc');
      assert.ok(!('plugin_entry_path' in rec), '直链结果不写 plugin_entry_path');
    });
  });

  // plugin 模式：结果带 source_data 就自动按官方 remote 契约入库
  var sfPlugin = mock.makeSongloft();
  await sfPlugin.storage.set('config', {
    enableOnlineSearch: true,
    onlineSources: [
      { id: 'p1', name: 'LXMusic', url: '/api/v1/jsplugin/lxmusic/api/search', token: 'SRC_TOKEN_xxx', enabled: true }
    ]
  });
  var apiPlugin = mock.loadPlugin(sfPlugin);
  await apiPlugin.onInit();
  var logPlugin = mock.CALL_LOG.length;

  await check('统一源：source_data 自动按 plugin 模式入库', function () {
    return apiPlugin.onHTTPRequest(req('POST', '/callback', {
      request: { intent: { name: 'play_music', slots: { song: { value: '晴天' } } } }
    })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.resultType, 'RESULT_MUSIC');
      var call = mock.CALL_LOG.slice(logPlugin).find(function (e) {
        return e[1].indexOf('/api/v1/jsplugin/lxmusic/api/search') >= 0 && e[1].indexOf('POST ') >= 0;
      });
      assert.ok(call, 'has source call');
      assert.strictEqual(call[2]['X-Songloft-Resolve-Url'], 'false');
      assert.strictEqual(call[2]['X-Fetch-Timeout-Ms'], '6000');
      assert.strictEqual(call[2]['Authorization'], 'Bearer SRC_TOKEN_xxx');
      var remote = mock.CALL_LOG.slice(logPlugin).find(function (e) {
        return e[1].indexOf('/api/v1/songs/remote') >= 0 && e[1].indexOf('POST ') >= 0;
      });
      var rec = JSON.parse(remote[1].split(' ').slice(2).join(' '))[0];
      assert.strictEqual(rec.plugin_entry_path, 'lxmusic');
      assert.ok('source_data' in rec, '带 source_data');
      assert.ok(!('url' in rec), 'plugin 模式不带 url');
    });
  });

  // 不支持 resolve 头的源：先带 false 试，空结果再无头重试
  var FALLBACK_PATH = '/api/v1/jsplugin/fallbacksource/api/search';
  var sfFallback = mock.makeSongloft();
  await sfFallback.storage.set('config', {
    enableOnlineSearch: true,
    onlineSources: [{ id: 'f1', name: '直链源', url: FALLBACK_PATH, token: '', enabled: true }]
  });
  var apiFallback = mock.loadPlugin(sfFallback, { fallbackPath: FALLBACK_PATH });
  await apiFallback.onInit();
  var logFallback = mock.CALL_LOG.length;

  await check('统一源：不支持 resolve 头时自动无头重试拿直链', function () {
    return apiFallback.onHTTPRequest(req('POST', '/callback', {
      request: { intent: { name: 'play_music', slots: { song: { value: '晴天' } } } }
    })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.returnValue.resultType, 'RESULT_MUSIC');
      var calls = mock.CALL_LOG.slice(logFallback).filter(function (e) {
        return e[1].indexOf(FALLBACK_PATH) >= 0 && e[1].indexOf('POST ') >= 0;
      });
      assert.strictEqual(calls.length, 2, '先带 resolve 头，再无头重试');
      assert.strictEqual(calls[0][2]['X-Songloft-Resolve-Url'], 'false');
      assert.ok(!('X-Songloft-Resolve-Url' in calls[1][2]), '第二次不带 resolve 头');
    });
  });

  await check('没有配置搜索源时在线兜底不请求', function () {
    var sfEmpty = mock.makeSongloft();
    return sfEmpty.storage.set('config', { enableOnlineSearch: true, onlineSources: [] }).then(function () {
      var apiEmpty = mock.loadPlugin(sfEmpty);
      return apiEmpty.onInit().then(function () {
        var logEmpty = mock.CALL_LOG.length;
        return apiEmpty.onHTTPRequest(req('POST', '/callback', {
          request: { intent: { name: 'play_music', slots: { song: { value: '晴天' } } } }
        })).then(function (r) {
          var j = JSON.parse(r.body);
          assert.strictEqual(j.returnValue.reply, '没有找到这首歌');
          var recent = mock.CALL_LOG.slice(logEmpty).map(function (e) { return e[1]; }).join(' ');
          assert.ok(recent.indexOf('/api/search') < 0, '没有搜索源就不发请求');
        });
      });
    });
  });

  await check('POST /search-providers/detect：自动检测常见音源，不吐 token', function () {
    return api2.onHTTPRequest(req('POST', '/search-providers/detect', { keyword: '晴天' })).then(function (r) {
      assert.strictEqual(r.statusCode, 200);
      var j = JSON.parse(r.body);
      assert.strictEqual(j.success, true);
      assert.ok(Array.isArray(j.data.sources), '返回检测源数组');
      var urls = j.data.sources.map(function (s) { return s.url; });
      assert.ok(urls.indexOf('/api/v1/jsplugin/lxmusic/api/search') >= 0, '检测到 LXMusic');
      assert.ok(urls.indexOf('/api/v1/jsplugin/ytdlp/api/search/topone') >= 0, '检测到 yt-dlp');
      assert.ok(r.body.indexOf('MOCK_JWT_TOKEN') < 0, '不回显宿主 token');
    });
  });

  await check('POST /search-providers/test：单源测试只回命中数/元数据，不吐 token', function () {
    return apiSelf.onHTTPRequest(req('POST', '/search-providers/test', {
      source_id: 's2', keyword: '晴天'
    })).then(function (r) {
      assert.strictEqual(r.statusCode, 200);
      var j = JSON.parse(r.body);
      assert.strictEqual(j.success, true);
      assert.ok(j.data.count >= 1, '测试命中');
      assert.strictEqual(j.data.first.title, '晴天');
      assert.ok(r.body.indexOf('SELF_TOKEN') < 0, '响应不含源 token');
    });
  });

  await check('config 往返 onlineSources：过滤无 url 项并生成 id', function () {
    return api2.onHTTPRequest(req('POST', '/config', {
      onlineSources: [
        { name: '有效源', url: '  /api/v1/jsplugin/ok/api/search  ', token: ' T ', enabled: true },
        { name: '无地址', url: '', enabled: true }
      ]
    })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.config.onlineSources.length, 1);
      assert.strictEqual(j.config.onlineSources[0].url, '/api/v1/jsplugin/ok/api/search');
      assert.strictEqual(j.config.onlineSources[0].token, 'T');
      assert.ok(j.config.onlineSources[0].id, '生成 id');
      return api2.onHTTPRequest(req('GET', '/config')).then(function (r2) {
        var j2 = JSON.parse(r2.body);
        assert.strictEqual(j2.onlineSources.length, 1);
      });
    });
  });

  await check('config GET 不再暴露在线引擎字段', function () {
    return api2.onHTTPRequest(req('GET', '/config')).then(function (r) {
      var j = JSON.parse(r.body);
      ['onlineProvider', 'onlineSearchPath', 'onlineImportMode', 'onlinePluginPath'].forEach(function (k) {
        assert.ok(!(k in j), '不应返回 ' + k);
      });
      assert.ok('onlineSources' in j, '只保留搜索源列表');
    });
  });

  await check('POST /config 传入旧 provider 字段被忽略', function () {
    return api2.onHTTPRequest(req('POST', '/config', { onlineProvider: 'hack' })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.ok(!('onlineProvider' in j.config), '配置响应不含引擎字段');
    });
  });

  // ---------- 9. Web 配置页（宿主托管 static/index.html） ----------
  console.log('\n[9] Web 配置页 static/index.html');
  var fs9 = require('fs');
  var pageHtml = fs9.readFileSync(path.join(__dirname, '..', 'static', 'index.html'), 'utf8');
  await check('static/index.html 存在且是完整 HTML', function () {
    assert.ok(pageHtml.indexOf('<!DOCTYPE html>') >= 0, '含 HTML 文档头');
    assert.ok(pageHtml.length > 1000, '页面内容非空');
  });
  await check('页面含全部表单控件（无 token 输入框）', function () {
    ['id="enable"', 'id="quality"',
     'id="sourcesBox"', 'id="detectBtn"', 'id="sourceList"', 'id="addSourceBtn"',
     'id="notFound"', 'id="saveBtn"', 'id="loadBtn"'].forEach(function (id) {
      assert.ok(pageHtml.indexOf(id) >= 0, '缺控件 ' + id);
    });
    assert.ok(pageHtml.indexOf('id="token"') < 0, '不应有手填 token 框');
  });
  await check('页面不再暴露在线引擎选项，常用源可一键检测', function () {
    ['id="provider"', 'id="source"', 'id="searchPath"',
     'id="importMode"', 'id="pluginPath"'].forEach(function (id) {
      assert.ok(pageHtml.indexOf(id) < 0, '不应再出现 ' + id);
    });
    assert.ok(pageHtml.indexOf('在线引擎') < 0, '不应再出现“在线引擎”文字');
    assert.ok(pageHtml.indexOf('全网搜歌接口') >= 0, '只保留全网搜歌接口概念');
    assert.ok(pageHtml.indexOf('自动检测已安装音源') >= 0, '提供一键检测按钮');
    assert.ok(pageHtml.indexOf('服务器地址') >= 0 && pageHtml.indexOf('https://你的域名/api/v1/jsplugin/aligenie-voice/callback') >= 0, '提示完整服务器 URL');
    assert.ok(pageHtml.indexOf('不用手填地址') >= 0, '明确无需手填常用源地址');
    assert.ok(pageHtml.indexOf('/api/v1/jsplugin/aligenie-voice/search-providers/detect') >= 0, '指向自动检测端点');
  });
  await check('页面用宿主注入的 SongloftPlugin API（免手填 token）', function () {
    assert.ok(pageHtml.indexOf('window.SongloftPlugin') >= 0, '引用宿主全局 API');
    assert.ok(pageHtml.indexOf('apiGet') >= 0, '用 apiGet 读配置');
    assert.ok(pageHtml.indexOf('apiPost') >= 0, '用 apiPost 存配置');
    assert.ok(pageHtml.indexOf('/api/v1/jsplugin/aligenie-voice/config') >= 0, '指向 /config');
    assert.ok(pageHtml.indexOf('/api/v1/jsplugin/aligenie-voice/search-providers/test') >= 0, '指向单源测试端点');
    assert.ok(pageHtml.indexOf('getAuthToken') < 0, '不自行管理 token');
  });
  await check('GET /setup 302 重定向到 static 页', function () {
    return api2.onHTTPRequest(req('GET', '/setup')).then(function (r) {
      assert.strictEqual(r.statusCode, 302);
      assert.ok(r.headers.Location.indexOf('/static/') >= 0, '重定向到 static');
    });
  });
  await check('POST /setup 返回 405（页面只读）', function () {
    return api2.onHTTPRequest(req('POST', '/setup', {})).then(function (r) {
      assert.strictEqual(r.statusCode, 405);
    });
  });

  // ---------- 10. publicPaths 声明校验（读 plugin.json） ----------
  console.log('\n[10] 清单声明校验');
  await check('plugin.json publicPaths 含 /callback 与 /setup，config 未放行', function () {
    var fs = require('fs');
    var p = path.join(__dirname, '..', 'plugin.json');
    var m = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.strictEqual(m.entryPath, 'aligenie-voice');
    assert.ok(m.publicPaths && m.publicPaths.indexOf('/callback') >= 0);
    assert.ok(m.publicPaths.indexOf('/setup') >= 0, 'Web 配置页免JWT');
    assert.ok(m.publicPaths.indexOf('/config') < 0, 'config 不可免JWT');
    assert.ok(m.permissions.indexOf('songs.read') >= 0);
    assert.ok(m.permissions.indexOf('net') < 0, 'fetch 无需 net 权限（官方：net 仅 UDP/TCP socket）');
  });

  // ---------- 汇总 ----------
  console.log('\n=== 结果：' + PASS + ' PASS / ' + FAIL + ' FAIL ===');
  console.log('\n[音频URL样例]');
  var sample = api.__sandbox ? null : null;
  // 回放一次拿到 URL 打印
  var last = await api.onHTTPRequest(req('POST', '/callback', { request: { intent: { name: 'play_music', slots: { song: { value: '七里香' } } } } }));
  console.log('  ' + JSON.parse(last.body).returnValue.actions[0].content.music[0].url);

  process.exit(FAIL === 0 ? 0 : 1);
})().catch(function (e) {
  console.error('验证脚本异常：', e);
  process.exit(2);
});
