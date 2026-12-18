/**
 * 宿主路由模拟验证 —— 复刻 Songloft 后端 RefreshPublicPaths / IsPublicPath 算法，
 * 验证 plugin.json 的 publicPaths 声明确实会让 /callback 绕过 JWT 鉴权。
 * 依据：internal/jsplugin/routes.go 的 RefreshPublicPaths / IsPublicPath 源码。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugin.json'), 'utf8'));

// 复刻 RefreshPublicPaths：prefix = "/api/v1/jsplugin/" + entryPath + trimSuffix(pp,"/")
function refreshPublicPaths(m) {
  const prefixes = [];
  for (const pp of (m.publicPaths || [])) {
    const p = pp.replace(/\/+$/, '');
    if (!p) continue;
    prefixes.push('/api/v1/jsplugin/' + m.entryPath + p);
  }
  return prefixes;
}
// 复刻 IsPublicPath：path == prefix || strings.HasPrefix(path, prefix+"/")
function isPublicPath(p, prefixes) {
  return prefixes.some(pre => p === pre || p.indexOf(pre + '/') === 0);
}

const prefixes = refreshPublicPaths(manifest);
console.log('=== publicPaths 免JWT路由验证 ===');
console.log('声明:', JSON.stringify(manifest.publicPaths));
console.log('宿主生成前缀:', JSON.stringify(prefixes));

let pass = 0, fail = 0;
function t(name, cond) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name); }
}

const callbackUrl = prefixes[0];
t('回调完整路径 = /api/v1/jsplugin/aligenie-voice/callback',
  callbackUrl === '/api/v1/jsplugin/aligenie-voice/callback');
t('阿里云 POST /callback 命中免JWT', isPublicPath(callbackUrl, prefixes));
t('/callback/ 子路径同样免JWT', isPublicPath(callbackUrl + '/', prefixes));
t('Web 配置页 /setup 免JWT（浏览器可直接打开）', isPublicPath('/api/v1/jsplugin/aligenie-voice/setup', prefixes));
t('其它插件路径不误放行', !isPublicPath('/api/v1/jsplugin/other-plugin/callback', prefixes));
t('普通 API 仍需 JWT', !isPublicPath('/api/v1/songs/1/play', prefixes));
t('/config 配置路由需 JWT（页面可打开但保存必须带 token）', !isPublicPath('/api/v1/jsplugin/aligenie-voice/config', prefixes));

console.log('\n=== 结果：' + pass + ' PASS / ' + fail + ' FAIL ===');
console.log('\n阿里云技能回调地址应填：');
console.log('  https://<你的公网域名或穿透域名>' + callbackUrl);
process.exit(fail === 0 ? 0 : 1);
