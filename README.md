# 天猫精灵语音点播本地曲库 · 项目总说明

目标：让天猫精灵播放自己的音乐（本地曲库 + 在线搜歌），绕开平台会员限制，对标小爱音箱的 XiaoMusic / Songloft。

本文件是**唯一入口说明**，合并了原先分散的插件说明、技能配置清单和早期原型说明。

## 结论先行

- **最终方案**：`songloft-aligenie-plugin/` —— 天猫精灵自定义技能回调 → Songloft 插件 → 搜歌 → 音频 URL 给音箱拉流。协议层已本地跑通（**26 + 6 项全过**）。
- **早期原型**：`ali_music/` —— 独立的零依赖 Python 服务，用于快速验证，可继续用但非推荐长期方案。
- **不变的边界**：天猫精灵平台封闭，语音入口仍需**实名开发者账号 + 公网 HTTPS 回调**；本地曲库与音频流走内网。这一点换任何后端都绕不开。

---

# 一、最终方案：aligenie-voice 插件

目录：`songloft-aligenie-plugin/`

## 1.1 它做什么

```
天猫精灵说"小曲库 播放七里香"
   → 阿里云 ASR/NLP → HTTPS 回调 /api/v1/jsplugin/aligenie-voice/callback（免 JWT）
   → 插件解析意图/槽位 → songloft.songs.search("七里香")
   → 本地没命中且开启在线兜底 → LXMusic 搜歌 → /api/v1/songs/remote 入库拿 id
   → 返回 RESULT_MUSIC + 音频URL（局域网地址 + /api/v1/songs/{id}/play?access_token=...）
   → 音箱同网段直连拉流播放（宿主 play 端点自带 Range）
```

- 点播：**播放 {歌名}**（槽位 `song`，dict/list 两种格式都支持）
- 播控：下一首 / 上一首 / 暂停 / 停止 / 音量调到 N（走宿主 media-players API）
- **在线兜底**：本地未命中时可自动走 LXMusic 在线搜歌 + remote 入库（默认关闭，需显式开启）
- 音频走内网，不上传任何音乐到云端

## 1.2 安装

> 仓库不含二进制成品包。先在 `songloft-aligenie-plugin/` 执行 `node build.js`
> 生成 `dist/aligenie-voice.jsplugin.zip`（源码与官方 hash 算法齐全，产出与发布版一致）。

1. Songloft 管理页 → 插件 → 上传 `songloft-aligenie-plugin/dist/aligenie-voice.jsplugin.zip`
   （或把 zip 放进服务器 `data/jsplugins/` 目录，重启自动扫描）
2. 启用插件。确认曲库已扫描（`songs.read` 权限用于搜歌）。
3. 验证后端就绪：浏览器打开 `http://<Songloft地址>/api/v1/jsplugin/aligenie-voice/health`
   应返回 `{"ok":true,"plugin":"aligenie-voice","ready":true}`。

### 开启在线搜歌兜底（可选，说库里没有的歌）

默认只播本地曲库。要像小爱语音助手那样"说歌名自动全网搜"，需先装好 **LXMusic 插件**（并确保其音源可用），再写插件配置：

```bash
POST /api/v1/jsplugin/aligenie-voice/config
{
  "enableOnlineSearch": true,   # 开启兜底
  "onlineSource": "wy",         # 音源：wy网易云 / tx QQ / kg酷狗 / kw酷我 / mg咪咕
  "onlineQuality": "320k"       # 目标音质
}
```

链路与小爱语音助手完全一致：`POST /api/v1/jsplugin/lxmusic/api/search` 搜歌 →
`POST /api/v1/songs/remote` 入库拿 id → 用宿主 `/play` 端点播放。差别只在入口（AliGenie 回调）
和出口（RESULT_MUSIC），这两端不依赖小爱。清单已加 `net` 权限。

## 1.3 目录结构

```
songloft-aligenie-plugin/
├── plugin.json          # 清单：entryPath / permissions / publicPaths / 双 hash
├── main.js              # 插件入口（QuickJS 直接跑，UMD 导出便于测试）
├── src/main.js          # 源码（与 main.js 同步）
├── build.js             # 零依赖打包脚本（复刻官方 hash 算法）
├── dist/
│   └── aligenie-voice.jsplugin.zip   # 可安装成品
└── test/
    ├── mock-host.js     # 模拟 Songloft 宿主 API（含 LXMusic/remote 端点）
    ├── verify.js        # 协议层验证（26 项）
    └── route-sim.js     # publicPaths 免JWT路由验证（6 项）
```

## 1.4 本地验证（无需安装 Songloft）

```bash
cd songloft-aligenie-plugin
node test/verify.js      # 协议层：解析/点播/播控/异常/在线兜底/config/清单，26 PASS
node test/route-sim.js   # 免JWT路由：publicPaths 生成与隔离，6 PASS
node build.js            # 重新打包（改 main.js 后执行）
```

**验证数据（2026-12-17 实测）**

- 协议层 26/26 PASS：
  - 本地点播：七里香→id1、江南→id2、海阔天空→id3；下一首/音量30 回复正确
  - 在线兜底：本地无「晴天」→ LXMusic 搜到 → `/api/v1/songs/remote` 入库 → 用新 id 900001 播放；链路确实调用两个宿主端点、关闭时不误触发、在线也无结果时友好提示、第二首 id 递增
  - config 路由：GET 默认关闭、POST 即时生效并持久化
  - 异常：非法 JSON / GET 误用 / 未知路径 / 搜不到歌 均按协议返回；清单声明校验通过
- 音频 URL 样例：`http://192.168.20.173:58091/songloft/api/v1/songs/1/play?access_token=<JWT>`
- 免JWT路由 6/6 PASS：回调路径命中、子路径命中、`/config` 仍需 JWT、其它插件与普通 API 不误放行
- 打包：entryHash / zipHash 已回填，zip 内 `plugin.json` + `main.js` 根级，CRC 校验无损

## 1.5 局限

- 在线兜底依赖 **LXMusic 插件**已安装且音源可用；音源直链失效时由宿主 source/resolver 重解析，仍可能受反爬影响
- 歌名需能被 ASR 准确识别；生僻字/外文名建议在平台给 `song` 槽位配同义词
- 语音入口仍需实名开发者账号 + 公网 HTTPS 回调（在线兜底解决的是"库里没有歌"，不是"免公网"）

---

# 二、天猫精灵技能平台配置清单

照着逐项填平台即可。所有「意图标识」「参数名」都与插件协议层严格对齐，不要随意改名。
平台入口：`https://iap.aligenie.com/` → 应用内容接入 → 技能应用平台 → 创建新技能。

## 2.1 两条铁律（决定成败）

1. **点播有兜底容错**：只要槽位带出歌名，即使意图名填错，插件也会拿去搜歌播放。
2. **播控没有容错**：下一首/上一首/暂停/停止/音量这 5 个意图，意图标识必须与下表**完全一致**，否则会被当成点播，去搜一首叫「下一首」的歌。

## 2.2 选技能类型（决定要不要调用词）

| 方案 | 类型 | 调用词 | 说明 |
|---|---|---|---|
| **A（首选）** | 个人技能（私域分享） | 可选「无调用词」 | 直接喊「播放七里香」，最接近 XiaoMusic。2026 年平台新能力，仍在内测；无调用词技能仅能在自有音箱使用、不能分享他人 |
| **B（稳妥）** | 自定义技能（从空白创建） | 必须带独特调用词 | 规则成熟，口令多一层前缀 |
| C（不推荐） | 音频内容技能 | 有调用词 | 只能播手动上传的音频，说歌名点不了指定曲 |

创建要点：分发权限勾「精灵音箱」；后端服务选「自建 Web Service」；收费选免费。若账号里没有「个人技能」入口或看不到「无调用词」选项，退回 B 方案。

### 调用词候选（B 方案用，别用「播放」）

官方规则：短语结构是 `<动词><调用词>`，「播放」是动词不是调用词；调用词全网唯一、发音相同也算重复，不能撞歌名/节目名。

| 候选 | 口令形态 | 说明 |
|---|---|---|
| **我的曲库** | 天猫精灵，我的曲库 播放七里香 | 首选，常用字、无歧义、不撞节目 |
| 本地音乐 | 天猫精灵，本地音乐 播放七里香 | 直观，略通用 |
| 私人歌单 | 天猫精灵，私人歌单 播放七里香 | 个人特征强 |
| 小曲库 | 天猫精灵，小曲库 播放七里香 | 短、好识别 |
| 家藏音乐 | 天猫精灵，家藏音乐 播放七里香 | 撞名概率小 |

真实踩坑：「苗苗点播」被音乐应用当点歌截走；「魔法少女」被内置同名节目接走；「狐伊丝」被 ASR 听成「福利斯」。**用常用字、不生造、不撞名**。

## 2.3 配实体（歌名槽位的词典）

路径：语音交互模型 → 实体 → 创建实体。

| 实体名称 | 实体标识 | 类型 | 用途 |
|---|---|---|---|
| 歌曲 | `song` | 自定义 | 歌名槽位，插件从 `slots.song` 取值 |

实体值三种填法（从优到次）：

1. **批量导入全部曲库歌名**（推荐）：实体详情页 → 批量添加 → 导入 CSV，把自己曲库里的歌名整理进去。自有库可控，最准
2. **算法推荐**：详情页 → 算法推荐 → 勾选「歌曲/歌手/专辑」导入，覆盖广但可能带入库里没有的歌
3. **手工添加**：一次最多 20 个，空格分隔后回车

**同义词必配**（ASR 常听错歌名）：如 `七里香;七里香周杰伦`、`海阔天空;海阔天空beyond`。平台模板为 `实体值;同义词`（GBK 编码，分号分隔）。

> 平台的公共实体主要是 `sys.date`/`sys.time`/`sys.location`/`sys.anyNumber` 等通用项，**没有稳定可用的中文歌曲公共实体**，所以自建 `song` 实体是正路。

## 2.4 建意图（6 个，标识照抄，别改中文）

路径：语音交互模型 → 意图 → 创建意图。

| 意图名称（随意） | 意图标识（必须照抄） | 默认意图 | 参数 |
|---|---|---|---|
| 播放歌曲 | `play_music` | 否 | `song` |
| 下一首 | `next` | 否 | 无 |
| 上一首 | `prev` | 否 | 无 |
| 暂停 | `pause` | 否 | 无 |
| 停止 | `stop` | 否 | 无 |
| 音量 | `volume` | 否 | `volume` |

> 插件实际识别的别名（填错标识时这些也能命中）：点播 `play`/`play_music`/`播放`/`播放歌曲`/`播放音乐`；下一首 `next`/`next_track`/`下一首`/`切歌`；上一首 `prev`/`previous`/`上一首`；暂停 `pause`/`暂停`；停止 `stop`/`停止`；音量 `volume`/`音量`/`SetVolume`。**照抄上表最稳。**

## 2.5 配语料（复制即可，模板式 `@{}` 语法）

语料类型选「模板式」，关键词用 `@{参数名}` 占位。大批量走「批量导入」：CSV 为 GBK 编码、分号分隔。

⚠️ **网页里手打 `{}` 只会被当普通文字，不会生成槽位**——这是最常见的翻车点，宁可走批量导入。

**播放歌曲（意图标识 `play_music`）**

```
播放@{song}
播放歌曲@{song}
点播@{song}
来一首@{song}
放一首@{song}
我想听@{song}
我要听@{song}
听@{song}
```

**下一首 / 上一首 / 暂停 / 停止**

```
下一首        上一首        暂停        停止
下一曲        上一曲        暂停播放    停止播放
切歌          上一首歌      先暂停      别放了
下一首歌
```

**音量（意图标识 `volume`）**

```
音量调到@{volume}
音量调到百分之@{volume}
把音量设成@{volume}
音量@{volume}
```

多轮提示：进入技能后，未退出时再说「下一首/暂停」无需重复调用词，能直接命中对应意图。语料不要在不同意图里重复，一句话不能同时命中两个意图。

## 2.6 配参数（意图详情 → 参数区）

| 意图 | 参数名 | 关联实体 | 必选 | 缺失处理 |
|---|---|---|---|---|
| 播放歌曲 | `song` | 歌曲（自定义） | 是 | 配追问语句「想听哪首歌？」，或默认值 |
| 音量 | `volume` | `sys.anyNumber` | 是 | 默认值 `30`，或配追问 |

⚠️ 勾选「必选」却既不填默认值、也不配追问语句，会导致对话出错或 Webhook 根本收不到请求。

## 2.7 配后端服务（公网回调 + 认证文件）

路径：后端服务 → 服务部署 → 自建 Web Service。

| 项 | 值 |
|---|---|
| 服务 URL | `https://你的域名/api/v1/jsplugin/aligenie-voice/callback` |
| 请求 Header | 如需鉴权，加自定义 header（插件 `publicPaths:["/callback"]` 已免 JWT，不冲突） |
| 回调方法 | POST（插件 `/callback` 只接受 POST，GET 返回 405） |

**认证文件（最容易卡住的一步）**：

1. 后端服务页下载认证文件，得到 `xxxxxx.txt`
2. 平台用 **HEAD 方法**拉取，URL 为 `<服务根路径>/<文件名>`，必须返回文件全文且 HTTP 200
3. 文件名必须与平台下载的一字不差（含大小写）
4. 推荐在反向代理层直接返回该静态 txt（最简单）；或让插件 `publicPaths` 追加该 txt 路径响应
5. 公网要求：域名需已备案；踩坑案例显示未备案域名拉不到文件，改用 `http://公网IP/路径` 反而能过

**内网/公网分工**：回调必须公网（阿里云主动访问你）；音频流不用公网——插件返回的是局域网地址 `http://<宿主机内网IP>/api/v1/songs/{id}/play?access_token=...`，音箱同网段自己拉流，走内网。

> `plugin.json` 已声明 `publicPaths: ["/callback"]`，宿主会放行该路径免 JWT，阿里云无需 token 就能回调；其它 API 仍受 JWT 保护（已验证不会误放行）。

## 2.8 训练与测试（漏掉这步前面全白干）

1. **语音交互模型训练**：实体页和意图页右上角都有「语音交互模型训练」按钮，导入语料/实体后必须提交训练，且有延迟，不是立即生效。改任何语料都要重新训练
2. **在线测试**：直接输入 `播放七里香`（A 方案）或 `我的曲库 播放七里香`（B 方案），不用喊「天猫精灵」。看返回是否为 `RESULT_MUSIC` + 歌曲链接
3. 返回「对不起，我暂时还不支持这项功能」→ 语料没命中或模型没训练完，检查槽位解析结果
4. **真机测试**：开启开关，在开发者淘宝账号绑定的音箱上喊；配合天猫精灵 APP 的对话记录看 ASR 原文，专有名词/生僻字最易识别错
5. 后端日志核对：插件会打印 `intent=... query=... slots=...`，确认歌名是否传到位

## 2.9 验收对照表

| 检查项 | 期望 |
|---|---|
| 在线测试「播放七里香」 | 返回 `RESULT_MUSIC`，`actions[0].content.music[0].name` 为七里香 |
| 后端日志 | `intent=play_music query=七里香 slots={"song":"七里香"}` |
| 音频 URL | `http://<内网IP>/api/v1/songs/<id>/play?access_token=...`，浏览器可播放 |
| 「下一首」 | 返回 `下一首`，触发宿主 media-player 切歌 |
| 「音量调到30」 | 返回 `音量已调到30` |
| 认证文件 | `curl -I https://域名/.../xxxxxx.txt` 返回 200 |

## 2.10 避坑清单（血泪版）

1. 语料手写 `@{song}` 不生效 → 必须批量导入（GBK/分号 CSV）
2. 导入后不点「语音交互模型训练」→ 模型不生效，在线测试永远答非所问
3. 意图标识填中文「下一首」→ 虽在别名表里，但建议填 `next` 最稳
4. 参数勾「必选」却无默认值/追问 → Webhook 收不到请求
5. 认证文件用 GET 自测通过但平台仍失败 → 平台用 HEAD，确认 HEAD 也返回 200
6. 域名未备案 → 平台拉不到文件，改用公网 IP
7. 调用词撞内置技能（歌名/节目名/「播放」）→ 被截流，技能永远唤不醒
8. 只配了回调、没配公网 → 阿里云够不到内网地址，技能无响应
9. 音箱与宿主机不同网段 → 音频 URL 拉不到流，表现为「点了没声音」
10. A 方案无调用词技能仅支持自有音箱，不能分享——别在需要分享他人的场景用

---

# 三、早期原型 ali_music（备查）

目录：`ali_music/` —— 纯 Python 标准库实现，零第三方依赖，Windows / Linux / NAS 均可运行。用于快速验证；长期使用建议迁到 Songloft 插件。

## 3.1 与 XiaoMusic 的功能差异

| 能力 | XiaoMusic（小爱） | 本项目（天猫精灵） |
|---|---|---|
| 本地曲库扫描 + 语音搜歌点播 | 支持 | 已实现 |
| Web 控制台 + 播放/暂停/切歌/音量 | 支持 | 已实现 |
| 播放自己的音乐、绕开会员 | 支持 | 支持（本地 URL / DLNA 推流） |
| 语音触发方式 | 拦截小爱协议，**原生口令**、免开发者账号 | 走**官方自定义技能**（实名 + 公网 HTTPS 回调 + 审核）或 DLNA 手动推流 |
| 在线下载入库（yt-dlp） | 内置 | 未实现（配置预留开关） |
| 循环/随机/收藏/多设备分组 | 支持 | 未实现 |

核心目标一致，功能覆盖约 6~7 成。语音触发的便利性与免账号这点，受平台封闭性限制。

## 3.2 快速开始

```bash
cd ali_music
python server.py
```

浏览器打开 `http://<本机IP>:8090/`，把音乐文件放进 `music/` 目录（子目录即歌单），点「重扫曲库」。

## 3.3 两种播放路径

**路径 A：DLNA 推流（局域网，免开发者账号）**
1. 天猫精灵 App → 我的 → 设置 → 开启 DLNA
2. Web 控制台点「扫描音箱」→「选择」
3. 搜索歌曲点播放，服务端把音频 URL 推给音箱（音箱需能访问 `http://<本机IP>:8090`）

**路径 B：AliGenie 自定义技能（可用语音，需公网）**
1. 天猫精灵开放平台 `https://iap.aligenie.com` 实名认证 → 创建语音技能
2. 配置意图：`play_music`（槽位 song）、`next`、`prev`、`pause`、`stop`、`volume`（槽位 volume）
3. 服务地址填技能 HTTPS 回调：`https://<你的域名>/aligenie`
4. 本机用 frp / cloudflared / ngrok 把 `8090` 映射成公网 HTTPS；或在 `config.json` 填 `public_base_url` 让音频 URL 也走公网
5. 真机测试 → 发布审核

## 3.4 目录与 API

```
ali_music/
  server.py              # HTTP 服务与路由
  config.json            # 配置（端口/token/公网地址/技能路径）
  web/index.html         # Web 控制台
  core/library.py        # 曲库扫描与模糊检索
  core/dlna.py           # SSDP 发现 + AVTransport/RenderingControl SOAP
  core/aligenie.py       # 天猫精灵技能协议适配
  music/                 # 放音乐文件，子目录即歌单
```

- `GET  /api/status` 状态
- `GET  /api/tracks?q=&playlist=` 搜索/按歌单列曲
- `GET  /api/playlists` 歌单列表
- `POST /api/rescan` 重扫曲库
- `GET  /api/devices` 扫描 DLNA 设备
- `POST /api/device/select` `{location}` 选择设备
- `POST /api/play` `{id}` 或 `{q}` 播放
- `POST /api/transport` `{action: play|pause|stop|next|prev}`
- `POST /api/volume` `{value: 0-100}`
- `GET  /stream/<id>` 音频流（支持 Range）
- `POST /aligenie` 技能回调

## 3.5 安全与限制

- `config.json` 的 `server.token` 留空表示不鉴权。**公网暴露前务必设置 token，并使用 HTTPS**
- 需在真实天猫精灵 + 开启 DLNA 的环境验证推流；无真机时播放控制返回「未选择音箱」
- 音频格式以 MP3 兼容性最好；FLAC/WAV 视固件而定

---

# 四、不变的平台边界

| 目标 | 现实可行路径 |
|---|---|
| 原厂天猫精灵 + 语音点歌名 | 官方技能回调（本项目），需实名 + 公网 HTTPS + 技能配置 |
| 免公网 + 语音控制播放（开关/切歌） | HA + MQTT 智能家居技能，但**点不了歌名** |
| 免公网 + 免账号 + 原生口令点歌名 | 天猫精灵 X1 刷机 + HA 语音卫星，型号强绑定、有变砖风险 |

天猫精灵不开放对话记录接口，第三方做不出 XiaoMusic 式的口令拦截层。网上没有可直接拿来用的成品；本项目完成度靠前，但真机语音这一公里谁都绕不开平台配置。

---

# 五、玩客云免费公网回传方案（零月费）

语音回调需要公网 HTTPS，但**不必付费**。核心是找一个"免费 + 域名固定 + 自带 HTTPS + 支持 armv7"的穿透。结论：**SakuraFrp（樱花 FRP）免费版**，是唯一同时满足这四项的方案。

## 5.1 为什么是 SakuraFrp

| 方案 | 域名固定 | 免费 HTTPS | armv7 | 判定 |
|---|---|---|---|---|
| **SakuraFrp 免费版** | ✅ 免费 `nyat.app` 子域名，绑定后长期不变 | ✅ 自动 HTTPS 免费证书 | ✅ 官方有 arm/v7 层 + 玩客云实机教程 | **推荐** |
| cpolar 免费版 | ❌ 随机域名 24h 变 | ✅ | ✅ | 淘汰（域名会变，技能失效） |
| NATAPP 免费版 | ❌ 随机域名强制更换 | ❌ 免费档无 HTTPS | ✅ | 淘汰 |
| 花生壳免费版 | ⚠️ 1 个壳域名（1 年） | ❌ 免费档无 HTTPS | ✅ | 淘汰 |
| cloudflared | ✅ | ✅ | ⚠️ 新版 32 位段错误，须老版本 | 不推荐 |
| Tailscale Funnel | ✅ | ✅ | ✅ | ❌ 大陆不稳 |
| frp 自建 | ✅ | 需自己配证书 | ✅ | 需买 VPS，不满足免费 |

关键：SakuraFrp 官方文档明确"为所有用户提供免费的 `nyat.app` 子域名和 SSL 证书"，二级前缀从词库挑、绑定隧道后长期固定，迁移隧道解析自动更新——正好绕开"免费域名会变"这个死结。

免费额度：10 Mbps、2 条隧道、5 GiB/月（每日签到可加量）。需实名认证（约 1 元，一次性，非月费）。

## 5.2 部署步骤

**1）注册与实名**：官网 `natfrp.com` 注册 → 完成实名认证 → 管理面板申请一个 `nyat.app` 免费子域名（前缀从词库挑，如 `我的名-myhome`）。

**2）建隧道（关键：节点选择决定要不要备案）**
- 因为用平台免费子域名、**没有自己的备案域名**，必须遵守 SakuraFrp 规则：
  - HTTP(S) 隧道用**内地节点** → 必须有备案域名 → 走不通
  - HTTP(S) 隧道用**非内地节点**（香港/海外） → 无需备案 → ✅ 选这个
  - 或 TCP 隧道透 HTTP → 也必须用非内地节点
- 隧道类型选 `HTTPS`，绑第 1 步的 `nyat.app` 子域名，本地 IP `127.0.0.1`，本地端口填 Songloft 端口（`58091`）。
- 打开"自动 HTTPS"设为"自动"，frpc 会从服务端自动加载证书，得到 `https://<你的子域>.nyat.app` 免证书错误。

**3）玩客云装 frpc（armv7）**
```bash
# 方式 A：官方 Docker 镜像（推荐，arm/v7 有官方层）
docker run -d --name frpc --network host \
  ghcr.io/natfrp/frpc:0.51.0-sakura-15.1 \
  -f <你的访问密钥>:<隧道ID>

# 方式 B：二进制 + systemd（玩客云实机教程验证过）
wget https://qianqu.me/frp/frpc_linux_arm -O /usr/local/bin/frpc
chmod +x /usr/local/bin/frpc
frpc -f <你的访问密钥>:<隧道ID>    # 后台运行写 systemd 自启
```
Docker 若用 host 网络之外的模式，SSDP 发现音箱会失败——与 Songloft 本身的要求一致。

**配套文件（已生成，在 `deploy/sakurafrp/`）**

| 文件 | 作用 |
|---|---|
| `frpc.service` | systemd 自启单元；默认用 SakuraFrp 官方 `-f 访问密钥:隧道ID` 方式（服务端自动下发配置，无需手写配置文件），注释里附了 `-c frpc.toml` 的备选 ExecStart |
| `frpc.env.example` | 环境变量模板；复制为 `/etc/frp/frpc.env` 填密钥与隧道 ID，权限 600，勿提交 git |
| `frpc.toml` | 标准 frp v0.52+ 的 TOML 配置模板（公网 HTTPS → 内网 HTTP，https2http 插件）。**SakuraFrp 官方 frpc 是 0.51-sakura/INI 分支、不读 TOML，用它时走 `-f` 方式、忽略本文件** |

玩客云落地命令（SakuraFrp 方式）：

```bash
mkdir -p /etc/frp
cp deploy/sakurafrp/frpc.env.example /etc/frp/frpc.env
chmod 600 /etc/frp/frpc.env
# 编辑 /etc/frp/frpc.env，填入 NATFRP_TOKEN 与 NATFRP_TARGET
cp deploy/sakurafrp/frpc.service /etc/systemd/system/frpc.service
systemctl daemon-reload
systemctl enable --now frpc
systemctl status frpc
journalctl -u frpc -f
```

改配置后 `systemctl restart frpc`。证书由 SakuraFrp 自动 HTTPS 下发，无需在玩客云放证书文件。

**4）技能平台回调地址**：填 `https://<你的子域>.nyat.app/api/v1/jsplugin/aligenie-voice/callback`（publicPaths 已免 JWT，阿里云能直接 POST 到）。

## 5.3 认证文件探测（必过的一关）

天猫精灵平台验证回调域名时，会用 **HEAD** 请求拉取一个指定文件名的 `.txt`，要求返回 200 且文件名一字不差。这一步和语音回调是两条独立路径，注意：

- 认证文件要放在**域名根目录**能被返回的位置，而插件的公开路由只能挂在 `/api/v1/jsplugin/aligenie-voice/` 前缀下，**接不到根路径请求**。
- 解决办法二选一：
  1. 让隧道临时指向一个能返回该 txt 的静态服务（如玩客云上 `python -m http.server` 放好文件），验证通过后再切回 Songloft 端口；
  2. 若平台支持自定义认证文件路径，直接把它指到插件的某个公开路径。
- 用 curl 自检：`curl -I https://<你的子域>.nyat.app/<认证文件名>.txt`，返回 `HTTP/2 200` 才算通过。

## 5.4 不变的分工（别把音频也塞进隧道）

- **公网隧道只跑回调**：阿里云 → 隧道 → 玩客云的语音指令，数据量极小。
- **音频走局域网**：回调返回给音箱的是 `http://192.168.x.x:58091/.../play` 内网地址，音箱自己来拉（见 1.2 节）。音频绕公网会慢且不稳，不要映射进隧道。

## 5.5 边界

- 免费隧道不承诺 SLA，适合个人自用；节点偶有抖动，技能偶尔失灵属正常，重载 frpc 即可。
- 非内地节点（香港/海外）国内访问延迟略高，但回调是小请求，实测可接受。
- 1 元实名是一次性认证成本，不是订阅费；之后零月费。
- 若哪天要求 24 小时高可靠，再升级 frp 自建（几元/月 VPS）或 cpolar 固定域名，链路不变、只换入口。
