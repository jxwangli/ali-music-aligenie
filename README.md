# 天猫精灵语音点播本地曲库 · 项目说明

目标：让天猫精灵播放自己的音乐（本地曲库 + 在线搜歌），绕开平台会员限制，对标小爱 XiaoMusic / Songloft。

## 快速结论

- **最终方案**：`songloft-aligenie-plugin/` —— 天猫精灵技能回调 → Songloft 插件 → 搜歌 → 音频 URL 给音箱拉流。协议层已本地验证（48 + 7 项全过）。
- **可选原型**：`ali_music/` —— 独立零依赖 Python 服务，仅在需要免 Songloft 的局域网 DLNA 推流时用（第三章）。
- **平台边界**：语音入口需**实名开发者账号 + 公网 HTTPS 回调**；曲库与音频流走内网。这点换任何后端都绕不开。

---

# 一、aligenie-voice 插件

目录：`songloft-aligenie-plugin/`

## 1.1 工作流程

```
说"小曲库 播放七里香"
  → 阿里云 ASR/NLP → HTTPS 回调 /api/v1/jsplugin/aligenie-voice/callback（免 JWT）
  → 插件解析原话 utterance 抠出歌名 → songloft.songs.search("七里香")
  → 本地未命中且开启在线兜底 → 统一在线搜索源 + /api/v1/songs/remote 入库拿 id
  → 返回 RESULT_MUSIC + 内网音频 URL
  → 音箱同网段直连拉流播放
```

- 点播：`播放 {歌名}`；播控：下一首 / 上一首 / 暂停 / 停止 / 音量调到 N（走宿主 media-players）
- 在线兜底默认关闭，需显式开启；音频走内网，不上传音乐

## 1.2 安装

> 仓库不含二进制成品。先在 `songloft-aligenie-plugin/` 执行 `node build.js` 生成 `dist/aligenie-voice.jsplugin.zip`。

1. Songloft 管理页 → 插件 → 上传该 zip（或放进服务器 `data/jsplugins/` 重启自动扫描）
2. 启用插件，确认曲库已扫描（`songs.read` 权限用于搜歌）
3. 验证：`http://<Songloft地址>/api/v1/jsplugin/aligenie-voice/health` 返回 `{"ok":true,"plugin":"aligenie-voice","ready":true}`

**在线搜歌兜底（可选）**：本地未命中时才触发。在线搜歌不再分引擎，只保留一个概念：**全网搜歌接口**。配置页点「自动检测已安装音源」，插件会探测常见音源插件（当前为 LXMusic / yt-dlp），能搜到歌就自动加入列表；不用手填常用源地址。旧配置会自动迁移成一条默认搜索源。

**推荐用插件内置配置页**（点选保存，不用手敲 JSON、不用填 token）：

在 Songloft 客户端/网页的**插件管理里点开本插件的页面**（配置页是插件自带的 `static/index.html`，随插件一起安装）。如果要播全网歌，勾选开关 → 点「自动检测已安装音源」→ 点「保存配置」即可。每行还能删除/停用/测试；只有自建 topone 接口才需要展开「自定义接口」。登录态由宿主自动注入（`SongloftPlugin.apiGet/apiPost`），**不用手填 token、不用记 token**——这就是"装上插件在插件里操作"的形态。

> 若用旧链接 `/api/v1/jsplugin/aligenie-voice/setup` 进入，会自动 302 跳到这个静态页。独立浏览器直接开静态页会因无宿主注入而提示"请在插件内打开"——属正常，回插件管理里点开即可。

等价的 curl（不用页面时）：

```bash
POST /api/v1/jsplugin/aligenie-voice/config
{
  "enableOnlineSearch": true,
  "onlineQuality": "320k",
  "onlineSources": [
    {
      "name": "我的在线源",
      "url": "/api/v1/jsplugin/ytdlp/api/search/topone",
      "token": "",
      "enabled": true
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `enableOnlineSearch` | 是否开启在线兜底；默认 `false` |
| `onlineQuality` | 传给搜索源的音质提示：`320k`（默认，与官方 MIoT 一致）/ `128k` / `flac`；天猫精灵建议 320k 或 128k，flac 可能播不出 |
| `onlineSources` | 搜索源数组，每项 `{id, name, url, token, enabled}`，按上下顺序优先，命中即停 |
| `notFoundReply` | 本地和在线都没找到时的回复 |

官方 topone 契约（已按 Songloft 插件指南核对）：请求 `POST {keyword, quality, source_id?, page?, page_size?}`；成功返回 `{code:0, msg, data:{title, artist, url?, plugin_entry_path?, source_data?, dedup_key?, ...}}`；未命中返回 `code != 0, data:null`。每个源先带 `X-Songloft-Resolve-Url: false` 请求（优先拿 `source_data`）；若源不支持、返回空，再不带该头重试一次拿直链。因此你**不需要选入库模式**：结果带 `source_data` 就 plugin 入库，带 `url` 就直链入库。所有请求都带 `X-Fetch-Timeout-Ms: 6000`，源 token 优先，否则用插件登录态。

配置页里每行可点「测试」（只回命中数和首条歌名，不把 token 回显到页面）；token 留空则用插件登录态。自动检测端点是 `/api/v1/jsplugin/aligenie-voice/search-providers/detect`，只探测常见音源路径并回可用源，不回显宿主 token。搜索源最终都走 `/api/v1/songs/remote` 入库 → 宿主 `/play`。

## 1.3 目录与验证

```
songloft-aligenie-plugin/
├── plugin.json       # 清单：entryPath / permissions / publicPaths / 双 hash
├── main.js           # 插件入口（QuickJS，UMD 导出便于测试）
├── src/main.js       # 源码（与 main.js 同步）
├── build.js          # 零依赖打包（复刻官方 hash 算法）
├── static/index.html # 插件内置配置页（宿主托管，免手填 token）
├── dist/aligenie-voice.jsplugin.zip
└── test/{mock-host.js, verify.js, route-sim.js}
```

```bash
cd songloft-aligenie-plugin
node test/verify.js      # 协议层 48 PASS
node test/route-sim.js   # 免JWT路由 7 PASS
node build.js            # 改 main.js 后重新打包
```

验证覆盖：本地点播、官方 `slotEntities` / `utterance` 解析、统一在线搜索源（旧配置迁移、按序命中、token、source_data/直链自动入库、无头重试）、播控、config 持久化、异常返回、publicPaths 隔离。

## 1.4 局限

- 在线兜底依赖配置页里填写的搜索源可用；音源直链失效时受反爬影响
- 意图需命中 `play_music` 平台才回调；语料/模型没训练好则收不到请求
- 语音入口仍需实名开发者账号 + 公网 HTTPS 回调

---

# 二、天猫精灵技能平台配置（照着做）

从上往下走一遍即可：2.1 准备 → 2.2 建技能 → 2.3 配后端 → 2.4 配语音模型 → 2.5 训练 → 2.6 测试。所有「意图标识」「参数名」与插件协议严格对齐，**别改名**。

## 2.1 准备：账号与实名

用**天猫精灵 App 绑定的那个淘宝账号**登录 `https://iap.aligenie.com/`（也可从 `https://www.aligenie.com/` → 技能应用接入 → 查看详情 进入），首次登录需签协议、完成实名认证（个人实名即可）。打不开时：关代理 / VPN 走国内直连，换无痕窗口，或从主站进。

## 2.2 创建技能

页面：技能应用平台 → 创建技能。

| 配置项       | 填写值                      | 备注                      |
| --------- | ------------------------ | ----------------------- |
| 技能类型      | 个人技能（有就选）/ 自定义技能 → 从空白创建 | 个人技能可无调用词，最接近 XiaoMusic |
| 技能名称      | `我的曲库`                   | 任意                      |
| 调用词       | `我的曲库`；个人技能可留空           | 全网唯一，不能用「播放」            |
| 分发渠道 / 设备 | 勾「精灵音箱」                  |                         |
| 后端服务      | 自建 Web Service           |                         |
| 收费        | 免费                       |                         |

**调用词规则**：结构是 `<动词><调用词>`，「播放」是动词不是调用词；调用词全网唯一、发音相同也算重复。候选：`我的曲库`（首选）、`本地音乐`、`私人歌单`、`小曲库`、`家藏音乐`。用常用字、不生造、不撞歌名 / 节目名（踩坑：「苗苗点播」被音乐应用截走，「魔法少女」被同名节目接走）。个人技能仅限自有音箱，不能分享。

## 2.3 配后端服务

页面：技能详情 → 后端服务。

| 配置项        | 填写值                                                               | 备注                             |
| ---------- | ----------------------------------------------------------------- | ------------------------------ |
| 服务 URL     | `https://<你的子域>.nyat.app/api/v1/jsplugin/aligenie-voice/callback` | `<你的子域>` 见第五章；公网回调             |
| 请求方法       | POST                                                              | `/callback` 只收 POST，GET 返回 405 |
| 自定义 Header | 留空                                                                | `publicPaths` 已免 JWT           |
| 认证文件       | 平台下载的 `xxxxxx.txt`，放域名根目录                                         | 平台用 HEAD 拉，须返回 200             |

**认证文件最容易卡住，先做**：下载 `xxxxxx.txt` → 放到 `https://你的域名/<文件名>` 能返回全文且 HEAD 200（文件名一字不差）→ 推荐在反向代理层直接返回该静态 txt，或让隧道临时指向能返回 txt 的静态服务，验证通过再切回 Songloft（详见 5.3）→ 域名需备案，未备案可用 `http://公网IP/路径` 试。

**分工**：回调必须公网（阿里云主动访问你）；音频走内网——插件返回 `http://<内网IP>/api/v1/songs/<id>/play?access_token=...`，音箱同网段自拉。

## 2.4 配语音交互模型

页面：语音交互模型。依次配实体、意图、参数与语料。

### 2.4.1 实体

| 实体名称 | 类型  | 标识              | 怎么加          | 实体值                 |
| ---- | --- | --------------- | ------------ | ------------------- |
| 歌曲   | 自定义 | `song`          | 自己创建         | 常用歌名 CSV（可选，GBK 分号） |
| 任意数字 | 公共  | `sys.anyNumber` | 点「引用公共实体」开开关 | 平台自带，无需填            |

`sys.anyNumber` 在「实体」页点「引用公共实体」打开开关即可。`song` 自己创建后填实体值：只导常用歌名即可（不必穷举），生僻字配同义词如 `七里香;七里香周杰伦`，格式 `实体值;同义词`（GBK、分号）。歌名不导实体也能点播（原话 `utterance` 兜底），但**音量参数必须关联数字实体**，否则「音量调到30」解析不出 30。语料若用「百分之」，可再引用 `sys.precentage`。

### 2.4.2 意图（6 个）

页面：语音交互模型 → 意图 → 创建意图。

| 意图名称（任意） | 意图标识（必须照抄）   | 关联参数     |
| -------- | ------------ | -------- |
| 播放歌曲     | `play_music` | `song`   |
| 下一首      | `next`       | 无        |
| 上一首      | `prev`       | 无        |
| 暂停       | `pause`      | 无        |
| 停止       | `stop`       | 无        |
| 音量       | `volume`     | `volume` |

**两条铁律**：① 点播有兜底——歌名带出即可，意图名填错也能搜歌播；② 播控无容错——这 5 个播控标识必须照抄，否则会被当成点播去搜一首叫「下一首」的歌。插件也认别名（`play`/`播放`、`next_track`/`切歌`、`previous`、`SetVolume`），但照抄最稳。

### 2.4.3 参数与语料

**都在「意图编辑页」里**：语音交互模型 → 意图 → 点某意图的「编辑」，同一个页面上半区是「单轮对话表达」（语料）、下半区是「参数」。先建参数，模板语料才能用 `@{参数名}` 引用。

| 意图           | 参数名      | 关联实体                  | 必选 | 默认值 / 追问   | 语料类型 | 语料内容                                                                                 |
| ------------ | -------- | --------------------- | -- | ---------- | ---- | ------------------------------------------------------------------------------------ |
| `play_music` | `song`   | 歌曲（`song`）            | 是  | 追问「想听哪首歌？」 | 模板式  | 播放@{song}；播放歌曲@{song}；点播@{song}；来一首@{song}；放一首@{song}；我想听@{song}；我要听@{song}；听@{song} |
| `next`       | 无        | —                     | —  | —          | 例句式  | 下一首；下一曲；切歌；下一首歌                                                                      |
| `prev`       | 无        | —                     | —  | —          | 例句式  | 上一首；上一曲；上一首歌                                                                         |
| `pause`      | 无        | —                     | —  | —          | 例句式  | 暂停；暂停播放；先暂停                                                                          |
| `stop`       | 无        | —                     | —  | —          | 例句式  | 停止；停止播放；别放了                                                                          |
| `volume`     | `volume` | 任意数字（`sys.anyNumber`） | 是  | 默认值 `30`   | 模板式  | 音量调到@{volume}；音量调到百分之@{volume}；把音量设成@{volume}；音量@{volume}                            |

**三个必看提醒**：① 语料类型默认停在「例句」，带 `@{}` 的必须手动切「模板式」，否则当普通文字；② 音量参数的关联实体必须是 `sys.anyNumber`，**别选成 `song`**；③ 参数勾「必选」却既不填默认值也不配追问 → Webhook 收不到请求。大批量语料走「批量导入」（GBK、分号 CSV）。

## 2.5 训练与测试（漏掉就全白干）

1. **训练**：实体页和意图页右上角都有「语音交互模型训练」，导入语料 / 实体后必须提交训练，有延迟、非立即生效；改任何语料都要重新训练
2. **在线测试**：输入 `播放七里香`（无调用词方案）或 `我的曲库 播放七里香`（有调用词方案），不用喊「天猫精灵」，看返回是否 `RESULT_MUSIC` + 链接
3. 返回「不支持这项功能」→ 语料没命中或模型没训练完
4. **真机测试**：在开发者淘宝账号绑定的音箱上喊，配合天猫精灵 App 对话记录看 ASR 原文（生僻字最易识别错）；后端日志核对 `intent / query / slots`

## 2.6 验收对照表

| 检查项         | 期望                                                             |
| ----------- | -------------------------------------------------------------- |
| 在线测试「播放七里香」 | 返回 `RESULT_MUSIC`，`music[0].name` 为七里香                         |
| 后端日志        | `intent=play_music query=七里香 slots={"song":"七里香"}`             |
| 音频 URL      | `http://<内网IP>/api/v1/songs/<id>/play?access_token=...` 浏览器可播放 |
| 「下一首」       | 返回 `下一首`，宿主切歌                                                  |
| 「音量调到30」    | 返回 `音量已调到30`                                                   |
| 认证文件        | `curl -I https://域名/.../xxxxxx.txt` 返回 200                     |

## 2.7 常见坑速查

1. 语料手写 `@{song}` 不生效 → 必须批量导入（GBK / 分号 CSV）
2. 导入后不点「语音交互模型训练」→ 模型不生效
3. 参数勾「必选」却无默认值 / 追问 → Webhook 收不到请求
4. 认证文件 GET 自测通过但平台仍失败 → 平台用 HEAD，确认 HEAD 也返回 200
5. 调用词撞内置技能（歌名 / 节目名 /「播放」）→ 技能永远唤不醒
6. 音箱与宿主机不同网段 → 音频 URL 拉不到流，表现为「点了没声音」

---

# 三、早期原型 ali_music（可选）

目录：`ali_music/`，纯 Python 标准库、零依赖，Windows / Linux / NAS 可跑。启动 `cd ali_music && python server.py`，浏览器开 `http://<本机IP>:8090/`，音乐放进 `music/`（子目录即歌单），点「重扫曲库」。

**只在一种情况下用**：想不挂 Songloft、免开发者账号、免公网，直接把歌推给局域网音箱——原型自带 DLNA 发现与推流，插件方案没有这个能力。语音点播仍走第一章插件方案；原型协议层是早期版本，不具备 `utterance` 原话抠歌名等修复。

---

# 四、不变的平台边界

| 目标                  | 可行路径                              |
| ------------------- | --------------------------------- |
| 原厂天猫精灵 + 语音点歌名      | 官方技能回调（本项目），需实名 + 公网 HTTPS + 技能配置 |
| 免公网 + 语音控制（开关 / 切歌） | HA + MQTT 智能家居技能，但点不了歌名           |
| 免公网 + 免账号 + 原生口令点歌名 | X1 刷机 + HA 语音卫星，型号绑定、变砖风险         |

天猫精灵不开放对话记录接口，做不出 XiaoMusic 式的口令拦截层；网上无现成成品。和小爱的真实差距只剩两条：① 需实名 + 公网 HTTPS 回调；② 意图命中依赖平台 NLU。歌名点播本身已对齐——靠 `utterance` 原话识别，无需穷举实体词典。

---

# 五、玩客云免费公网回传（零月费）

回调需公网 HTTPS，但不必付费。结论：**SakuraFrp（樱花 FRP）免费版**——唯一同时满足「免费固定域名 + 自带 HTTPS + 支持 armv7」的方案。cloudflared 新版在 32 位会段错误、Tailscale Funnel 大陆不稳、cpolar / NATAPP 免费版域名不固定，都不如它。免费额度 10 Mbps / 2 隧道 / 5 GiB/月（签到加量），实名约 1 元一次性，之后零月费。

## 5.1 网页上：注册并建隧道

1. `natfrp.com` 注册 → 实名认证 → 进「隧道管理」
2. 「用户中心 → 访问密钥」复制访问密钥（后面填 `NATFRP_TOKEN`）
3. 「隧道 → 创建隧道」按下面填：

| 项         | 填什么                                 |
| --------- | ----------------------------------- |
| 节点        | **非内地节点**（香港 / 海外），免备案              |
| 类型        | `HTTPS`                             |
| 域名        | 平台免费子域名 `<前缀>.nyat.app`（记下它，回调地址要用） |
| 本地地址 / 端口 | `127.0.0.1` / `58091`（Songloft 端口）  |
| 自动 HTTPS  | 开                                   |

1. 建好后，在隧道列表记下该隧道的 **ID**（纯数字，后面填 `NATFRP_TARGET`）

## 5.2 玩客云上：装 frpc（二选一，推荐 A）

**方式 A · 二进制 + systemd（推荐，配套文件就是这套）**

```bash
# 1) 确认架构：玩客云应输出 armv7l
uname -m

# 2) 下载 frpc：管理面板 → 软件下载 → frpc → Linux/armv7 → 复制链接
#    若启动报 Illegal instruction，改下 arm_garbage 版
mkdir -p -m 755 /usr/local/bin && cd /usr/local/bin
curl -Lo frpc <复制的下载链接>
chmod 755 frpc && frpc -v

# 3) 填密钥与隧道 ID
mkdir -p /etc/frp
cp deploy/sakurafrp/frpc.env.example /etc/frp/frpc.env
chmod 600 /etc/frp/frpc.env
# 编辑 /etc/frp/frpc.env：NATFRP_TOKEN=访问密钥，NATFRP_TARGET=隧道ID

# 4) 装自启服务
cp deploy/sakurafrp/frpc.service /etc/systemd/system/frpc.service
systemctl daemon-reload && systemctl enable --now frpc
journalctl -u frpc -f      # 看到隧道上线日志即成功
```

**方式 B · Docker（不想装二进制时用）**

```bash
docker run -d --name frpc --network host \
  ghcr.io/natfrp/frpc:0.51.0-sakura-15.1 -f <访问密钥>:<隧道ID>
```

Docker 必须用 `--network host`，否则 SSDP 发现音箱失败。

## 5.3 配套文件 `deploy/sakurafrp/`

| 文件                 | 作用                                                                     |
| ------------------ | ---------------------------------------------------------------------- |
| `frpc.service`     | systemd 自启；默认 `frpc -f 密钥:隧道ID`（服务端下发配置，无需本地配置文件）；附 `-c frpc.toml` 备选行 |
| `frpc.env.example` | 密钥 / 隧道 ID 模板，复制成 `/etc/frp/frpc.env`（权限 600，勿提交 git）                  |
| `frpc.toml`        | 标准 frp v0.52+ TOML 模板；SakuraFrp 官方 frpc 不读 TOML，仅自建 frps 时才有意义         |

## 5.4 填回调地址

`https://<你的子域>.nyat.app/api/v1/jsplugin/aligenie-voice/callback`

## 5.5 认证文件探测（最易卡住）

平台用 **HEAD** 拉指定 `.txt`，要求 200 且文件名一字不差。插件路由挂在 `/api/v1/jsplugin/aligenie-voice/` 前缀下，**接不到域名根路径**。做法：

1. 后端服务页下载认证文件 `xxxxxx.txt`
2. 临时把隧道本地端口指到能返回该 txt 的静态服务：把 txt 放进某目录，`cd 该目录 && python -m http.server 58091`；或在反向代理层直接返回该静态文件
3. 自检 `curl -I https://<子域>.nyat.app/<文件名>.txt` → `HTTP/2 200`
4. 平台验证通过后，把隧道端口改回 `58091`（Songloft）

## 5.6 分工与边界

- 公网隧道只跑回调；音频走局域网（返回 `http://192.168.x.x:58091/.../play`），不要映射进隧道
- 免费隧道无 SLA，偶有抖动，重载 frpc 即可；非内地节点延迟略高但回调是小请求
