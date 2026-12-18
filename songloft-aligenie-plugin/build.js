/**
 * 插件打包脚本（复刻官方 @songloft/plugin-builder 的 hash 算法，零外部依赖）。
 * 运行： node build.js
 * 产出： dist/aligenie-voice.jsplugin.zip （plugin.json + main.js 在 zip 根级）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const DIST = path.join(ROOT, 'dist');
const MANIFEST = path.join(ROOT, 'plugin.json');
const MAIN = path.join(ROOT, 'main.js');
const STATIC_INDEX = path.join(ROOT, 'static', 'index.html');

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

// canonical zipHash：除 plugin.json 外所有文件，按 posix 路径升序，
// 每个文件写 path + "\n" + sha256(content) + "\n"，最后对拼接串 sha256。
// files: [{ src: 磁盘路径, name: zip 内相对路径 }]
function computeZipHash(files) {
  const entries = [];
  for (const f of files) {
    const rel = f.name.replace(/\\/g, '/');
    if (rel === 'plugin.json') continue;
    entries.push({ path: rel, hash: sha256(fs.readFileSync(f.src)) });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const h = crypto.createHash('sha256');
  for (const e of entries) h.update(e.path + '\n' + e.hash + '\n');
  return h.digest('hex');
}

// 极简 ZIP 打包（store 模式，无压缩），保证文件在根级。
// files: [{ src: 磁盘路径, name: zip 内文件名 }]
function writeZip(zipPath, files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const crcTable = (function () {
    const t = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  for (const f of files) {
    const name = f.name;
    const nameBuf = Buffer.from(name, 'utf8');
    const data = fs.readFileSync(f.src);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));

    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  fs.writeFileSync(zipPath, Buffer.concat([...chunks, centralBuf, end]));
}

function main() {
  if (!fs.existsSync(MAIN)) throw new Error('main.js not found at plugin root');
  if (!fs.existsSync(STATIC_INDEX)) throw new Error('static/index.html not found');
  if (!fs.existsSync(DIST)) fs.mkdirSync(DIST, { recursive: true });

  const packFiles = [
    { src: MAIN, name: 'main.js' },
    { src: STATIC_INDEX, name: 'static/index.html' }
  ];
  const entryHash = sha256(fs.readFileSync(MAIN));
  const zipHash = computeZipHash(packFiles); // 除 plugin.json 外：main.js + static/index.html

  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  manifest.entryHash = entryHash;
  manifest.zipHash = zipHash;
  const manifestStr = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(MANIFEST, manifestStr, 'utf8');

  // 打包：plugin.json（已回填 hash）+ main.js + static/index.html
  const zipPath = path.join(DIST, 'aligenie-voice.jsplugin.zip');
  writeZip(zipPath, [
    { src: MANIFEST, name: 'plugin.json' }
  ].concat(packFiles));

  console.log('entryHash = ' + entryHash);
  console.log('zipHash   = ' + zipHash);
  console.log('packed    = ' + zipPath + ' (' + fs.statSync(zipPath).size + ' bytes)');
}

main();
