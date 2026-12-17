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
    return api2.onHTTPRequest(req('POST', '/config', { enableOnlineSearch: true, onlineSource: 'tx', onlineQuality: '128k' })).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.success, true);
      assert.strictEqual(j.config.enableOnlineSearch, true);
      assert.strictEqual(j.config.onlineSource, 'tx');
    });
  });
  await check('POST /config 后同一 handler 立即生效', function () {
    return api2.onHTTPRequest(req('GET', '/config')).then(function (r) {
      var j = JSON.parse(r.body);
      assert.strictEqual(j.enableOnlineSearch, true);
      assert.strictEqual(j.onlineQuality, '128k');
    });
  });

  // ---------- 8. publicPaths 声明校验（读 plugin.json） ----------
  console.log('\n[8] 清单声明校验');
  await check('plugin.json 声明 publicPaths=/callback（免JWT回调关键）', function () {
    var fs = require('fs');
    var p = path.join(__dirname, '..', 'plugin.json');
    var m = JSON.parse(fs.readFileSync(p, 'utf8'));
    assert.strictEqual(m.entryPath, 'aligenie-voice');
    assert.ok(m.publicPaths && m.publicPaths.indexOf('/callback') >= 0);
    assert.ok(m.permissions.indexOf('songs.read') >= 0);
    assert.ok(m.permissions.indexOf('net') >= 0, 'net 权限（在线搜歌需要）');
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
