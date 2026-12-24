# qsyy · 平台适配与实现细节

本文档面向想了解 / 参与平台适配的开发者,说明认证、缓存解密、在线播放与
跨平台定位的实现原理。项目总览见[仓库根 README](../README.md)。

## 跨平台架构

所有 OS 相关的逻辑集中在 `app/standalone/platform.mjs`:
客户端安装定位(`CLIENT_ROOTS`)、签名库路径(`NATIVE_LIBS`)、
数据/缓存目录(`CLIENT_DATA`)、Cookie 读取方式、ffmpeg 查找、
文件管理器与客户端拉起命令。新增平台 = 在这个文件里加一个分支。

| 关注点 | macOS | Windows |
|--------|-------|---------|
| 客户端安装 | `/Applications/汽水音乐.app` | `%LOCALAPPDATA%\Programs\qishui`(含 Program Files 回退) |
| 客户端数据 | `~/Library/Application Support/SodaMusic` | `%APPDATA%\SodaMusic` |
| Cookie 库 | 同上目录 `Cookies`(明文 SQLite) | 同上 |
| 签名库 | `Contents/Frameworks` 下的 dylib | `resources\app.asar.unpacked` 下的 DLL |
| ffmpeg | Homebrew 路径 | `C:/ffmpeg/bin` 等 |
| 打开目录 | `open` | `explorer` |
| qsyy 自有缓存 | `~/Library/Caches/qsyy` | `%LOCALAPPDATA%\qsyy` |

缓存扫描链(`app/bridge/lib/runtime.js`)同样按平台解析:
restore 脚本、lmdb 模块、ffmpeg(仅导出转码使用)与 `LunaCacheV2` 缓存目录。
CENC 解密是纯 JS(`bridge/lib/cenc.js`),不加载客户端原生模块。

## 环境变量

所有路径与行为都可用环境变量覆盖,无需改代码:

| 变量 | 默认 | 作用 |
|------|------|------|
| `QSYY_PORT` / `SODA_APP_PORT` | `18790` | 服务监听端口 |
| `QSYY_HOST` | `127.0.0.1` | 设为 `0.0.0.0` 开放局域网访问 |
| `QSYY_CACHE_DIR` / `QISHUI_CACHE_DIR` | 客户端 `LunaCacheV2` 位置 | 缓存扫描目录 |
| `QSYY_COOKIES_DB` | 客户端 `Cookies` 库 | 会话 Cookie 数据库路径 |
| `QSYY_DOWNLOAD_DIR` | `~/Downloads/qsyy` | 下载输出目录 |
| `QSYY_SODA_ROOT` / `QISHUI_SODA_ROOT` | 按平台自动定位 | 客户端安装根目录 |
| `FFMPEG_PATH` | 按平台候选列表查找 | ffmpeg 可执行文件 |
| `QSYY_PLATFORM` | `process.platform` | 强制按指定平台解析运行时(调试用) |
| `QSYY_DEBUG` / `SODA_DEBUG` | 关 | 调试日志 |
| `TTNET_DEBUG` | 关 | 打印 track_v2 原始响应摘要 |

## 移动端(Android)

安装包在本机进程里用 nodejs-mobile 跑同一份 standalone 服务,WebView 打开
`http://127.0.0.1:18790`,不用填写电脑地址。

Mac / Windows 免扫码,是因为桌面汽水(Electron)把 `Cookies` SQLite 和
`LunaCacheV2` 写在**当前 OS 用户**目录里:

| 端 | 汽水数据目录 | qsyy 为什么读得到 |
|----|--------------|-------------------|
| macOS | `~/Library/Application Support/SodaMusic` | 同一 macOS 用户,文件权限允许同用户进程读 |
| Windows | `%APPDATA%\SodaMusic` | 同一 Windows 用户,同上 |
| Android | `/data/data/com.luna.music/` 与 `Android/data/com.luna.music/` | **每个 App 是不同的 Linux UID**,系统禁止 qsyy 读汽水的私有目录 |

所以「手机上也装了汽水 App」并不等于 Mac 那种「同一用户目录」。qsyy 仍然会:
检测 `com.luna.music` 是否安装、尝试读共享存储、用系统文件选择器让用户授权
汽水数据目录(能读到 `Cookies` 就拷进 `soda-import/` 当桌面会话用)。读不到时
用汽水 App 扫码拿网页会话和歌单。扫码轮询在安卓上会再走一层 WebView(同源
`api.qishui.com`),避免 Node 直连护照接口被 `error_code=7` 卡住一直「等待中」。
没有 mssdk/cronet,在线播放走扫码会话直链。汽水安卓缓存是另一套 `.mdl`,不是
桌面 `LunaCacheV2`,即使授权了目录也不能当桌面缓存来播。

构建时 Gradle 下载 libnode(不入库),只打 arm64。内存页大于 4096 字节的设备
会停在错误说明,而不是在加载原生库时闪退。

电脑上的服务仍可对局域网浏览器开放:

```bash
# 在桌面机上开局域网访问,手机连同一 Wi-Fi 打开打印出的地址
QSYY_HOST=0.0.0.0 npm run standalone
# → [qsyy] LAN: http://192.168.x.x:18790
```

移动端适配内容:

- **响应式 UI**:≤720px 侧栏变为抽屉(左上角按钮开合、点遮罩/选歌单自动收起)、
  歌曲列表隐藏歌手/专辑列、播放器压缩为两行紧凑布局、各面板改为近全宽;
  ≤1020px 平板档隐藏专辑列
- **触屏优化**:`pointer: coarse` 下加大按钮/行高触控目标,进度条 `touch-action: none`
  支持拖动,MediaSession 让锁屏/控制中心显示曲目与快捷键
- **PWA 安装**:Android Chrome「安装应用」即可获得独立全屏窗口
  (含 manifest、safe-area 适配、SVG 图标)
- **音频播放**:所有流式接口都支持 Range,移动浏览器可正常拖动进度

平台差异说明:APK 会检测本机汽水、尝试读共享存储、并允许用户授权目录;
读不到私有沙盒时走扫码。连到桌面端的手机浏览器仍然由桌面端提供缓存直读
和在线签名。

## 容器(Docker)

镜像跑同一份 standalone 服务,`QSYY_HOST=0.0.0.0`。容器里没有汽水客户端,
因此没有 LunaCache 直读和 mssdk/cronet;侧栏扫码拿到网页会话后走在线播放,
也可以导入歌单包播本地音频。数据卷挂 `/data`(网页会话、增量库、下载目录)。
这是部署方式,不是 Linux 桌面承诺。定义见仓库根目录 [Dockerfile](../Dockerfile)
与 [docker-compose.yml](../docker-compose.yml)。发版后维护者本机
`docker build && docker push ghcr.io/shiaho777/qsyy`。

## 目录结构

```
app/
├── standalone/            # 独立应用
│   ├── server.mjs         # 应用服务器(API 代理 + 流式播放 + 缓存/下载管理)
│   ├── platform.mjs       # 跨平台平台层(客户端定位/Cookie/ffmpeg/文件管理器)
│   ├── ttnet-helper.mjs   # 常驻签名子进程(复用客户端网络栈,零登录在线播放)
│   ├── public/            # 前端(原生 JS,无框架,虚拟化懒加载)
│   └── device.json        # 设备参数覆盖(可选,不入库)
├── bridge/
│   ├── restore_cache.js   # 缓存扫描快照 + 缓存同步/单曲还原(调用 lib/cenc.js 解密)
│   ├── lib/               # RestoreService / 事件总线 / 跨平台运行时解析 / cenc.js CENC 解密(纯 JS)
│   └── node_modules/      # lmdb(原生模块,npm install 安装)
├── tools/                 # 辅助小工具(decode-wav 调试解码器)
├── LICENSE
└── PLATFORM-macOS.md      # 本文
```

## 认证原理

- 会话凭据:读取已登录客户端的 Cookies(明文 SQLite `Cookies` 库)
  + 设备参数(deviceid/installid,可在 `device.json` 覆盖)。
  客户端登录态每 2 分钟自动重读,Cookies 过期后打开一次客户端即可刷新。
  客户端 Cookie 库不存在时(Android / Docker / 未安装客户端)回落扫码网页会话。
- API 形态:`https://api.qishui.com/luna/pc/*`(GET `/me`、`/me/playlist`、
  `/playlist/detail` 等),幂等 GET 带 30/60/90 秒短缓存,`fresh=1` 强制直连。
- 兜底:签名库缺失时走扫码网页会话(`/api/weblogin/*`,passport 接口,
  会话存 OS 缓存目录下的 `web-session.json`(与增量库同目录),旧路径
  `app/standalone/web-session.json` 启动时迁过去;不入库)。

## 播放通路

`GET /api/stream/:trackId` 按以下优先级出流(全部支持 Range):

1. **客户端缓存直读** — LMDB 快照定位 `chunkId`,未加密条目直接流式返回;
   CENC 加密条目先解密(并发上限 2,按 chunkId 记忆避免重复解密)
2. **在线播放** — 客户端缓存只有 30s 试听片段时优先走在线(60s/完整),
   未缓存时在线通路边下边播,同时后台下载为**增量缓存**
   (播放专用下载道,批量下载永不抢占),下次播放秒开
3. **降级链** — ttnet 签名子进程 → 扫码网页会话 → 客户端短试听片段

在线直链由 `ttnet-helper.mjs` 常驻子进程解析:通过 `process.dlopen`
(mssdk 先于 cronet 引擎加载,三平台同序)只读加载客户端自带的签名库,
再 require 客户端的 `ttnet.node`,以客户端登录态调用 `track_v2` 拿到
签名 CDN 直链。子进程崩溃自愈(原生 CHECK 失败只杀 helper,主服务按需重拉)。
同一响应还顺带带回音效配置、逐字歌词与 VIP 试听判定。

## HTTP API 一览

前端只消费这些接口,第三方集成也以此为准:

| 路由 | 说明 |
|------|------|
| `GET /api/me` · `/api/playlists` · `/api/playlist/:id` · `/api/collections` | 官方 API 代理(带短缓存,`?fresh` 直连) |
| `GET /api/stream/:trackId` | 播放出流(缓存直读 / 在线,支持 Range) |
| `GET /api/online/:trackId` | 查询在线可播性(音质 / 试听判定) |
| `GET /api/cache-status?ids=` | 批量查询客户端缓存 + 自有增量缓存状态(≤80 ids) |
| `GET /api/lyrics/:trackId?set=&source=&title=&artist=&ttmlFile=` | 逐字歌词(v2 JSON + 标准 LRC)。`set` 指向缓存库时优先读同目录歌词文件,`source=local|qishui|auto` 控制来源,`fresh=1` 强制在线(含重试 TTML 负缓存)。官方歌词缺逐字时间轴时自动兜底社区 TTML 库(amll-ttml-db,CC0,`source:'ttml-db'`,索引磁盘缓存 24h、未命中负缓存 30min);`title`/`artist` 供兜底匹配非当前播放曲目;`ttmlFile` 手动指定社区库文件覆盖(歌词面板"匹配歌词"入口)。所有来源落盘前统一做副歌重复行检测(`chorus:true`),TTML 背景人声/罗马音/对唱歌者分离为 `bg`/`roman`/`agent` 字段 |
| `GET /api/ttml/search?title=&artist=&limit=` | 社区 TTML 库手动匹配候选(标题精确>前缀>包含,歌手命中加分,同曲取最新);只读,应用走 `ttmlFile` 参数 |
| `GET /api/lyrics/current` | 当前播放中的歌词快照(供 OBS / 本地集成);脏门控序列化 + ETag/304 |
| `GET /v1/lyric` | Folia 兼容的只读歌词接口:秒制行/字时间、`offset`(ms,正=延后)、`clipStartMs`、`wordByWord`(逐行源自动合成逐字)、`backgroundVocals`(TTML 背景人声)、`romanization`(TTML 罗马音);无播放/无歌词返回 `null`;脏门控序列化(状态不变零开销)+ ETag/304 + `Cache-Control: no-cache` + CORS `*`,外部歌词组件可直接轮询 |
| `GET` / `POST /api/now-playing` | 读取 / 更新当前播放状态(曲目、进度、播放状态、随机/循环/音量、歌词、32 段频谱)；频谱驱动 OBS 页面的封面频谱环、粒子和波形。GET 脏门控序列化(按 `lyrics=0` 分变体)+ ETag/304,高频轮询空闲零开销 |
| `GET` / `POST /api/player/control` | OBS 播放器控件 → 主页面的短期命令队列(播放/暂停、切歌、拖动进度、随机/循环、音量、跳队列;15 秒过期,同源写入) |
| `GET /api/player/control/stream` | 同一命令队列的 SSE 推送(主页面订阅;后台标签页也能即时响应) |
| `GET` / `POST /api/player/queue` | 当前播放队列快照(供 OBS 队列抽屉显示与跳转) |
| `GET /obs.html` | 重定向到 `/obs-folia/`(Folia Tilt 移植版,独立 AGPL-3.0 模块) |
| `GET /obs-folia/` | Folia 全屏歌词舞台 + 悬浮播放器胶囊(可作 OBS 浏览器源;`?mode=tilt|cappella|fume` 切换动画,默认 tilt,播放器展开后也有模式切换按钮组,切换同步地址栏不刷新;`?controls=0` 隐藏控件;fume 可选 `?fumeBg=1` 原生画布背景;轮询走 ETag/304,状态不变零传输) |
| `GET /obs-stage.html` | qsyy 自研全屏舞台(Lumi / Tilt / Pendolo) |
| `GET /obs-card.html` | 底部字幕卡片 / 透明叠加版(Aurora / Neon / Mirror) |
| `GET /api/effects` · `/api/effects/:key` · `/api/effect-config?url=` | 音效目录 / 预置 DSP 链 / 智能音效配置 |
| `GET /api/cover?url=` | 封面图代理 |
| `POST /api/download` · `GET /api/downloads` | 下载任务(转码格式 / 音质可选) |
| `POST /api/downloads/batch` | 批量加入导出队列，每次最多 500 首 |
| `POST /api/downloads/control` | 通过 `action` 暂停排队（`pause`）或继续处理（`resume`） |
| `POST /api/downloads/verify` | 按 `jobId` 校验导出文件的大小和 SHA-256 |
| `GET /api/progress-stream` · `/api/progress` | 增量缓存进度(SSE 脏门控 / 轮询) |
| `GET /api/events` | 下载任务事件流(SSE,push-on-change) |
| `GET /api/monitor/:trackId` | 长轮询(≤120s):等用户在官方客户端播放出缓存 |
| `GET /api/store/sets` · `/api/store/tracks` 及对应 POST | 缓存库列表 / 切换 / 创建 / 删除 / 清理 / 移除曲目(`create`/`sync` 接受 `dir` 自定义父目录) |
| `POST /api/store/sync` · `GET /api/store/sync-status` | 同步客户端缓存为库:导入音频本体(明文直拷 / CENC 解密)+ 后台补档案 |
| `POST /api/pick-directory` | 系统目录选择器(仅桌面壳;浏览器端返回 400,前端退化为文本输入) |
| `GET /api/backup` · `POST /api/restore` | tar 备份导出 / 流式导入(路径穿越安全) |
| `GET /api/weblogin/status` · `/qr` · `/poll` · `POST /logout` | 扫码网页会话兜底通路 |
| `GET /api/stats` | 缓存总大小(info.db 快照只读统计) |
| `GET /api/version` | 应用版本号 + 仓库地址 + pid + shell(侧栏 GitHub 行 / 检查更新 / 实例接管识别) |
| `GET /api/latest-release` | 最新 Release 的 tag(检查更新兜底：读网页 302 跳转，不受 API 限流影响) |
| `GET /api/release/latest` | 最新 Release 完整元数据(tag/版本/changelog body/链接，更新弹窗用；API 主通道 30min 缓存，失败回退 302 tag) |
| `POST /api/open-downloads` · `/api/open-client` | 打开下载目录 / 拉起官方客户端 |

## 缓存读取与解密原理

汽水本地缓存(LunaCacheV2 的 `.bin`)通常**未加密**,可直接复制为标准
M4A/MP4 播放;部分条目或在线 CDN 下载的流是 **CENC AES-128-CTR 加密**,
moov 明文、音频样本加密,每个音质一条密钥,密钥材料在缓存条目的
`encrypt_info.spade_a` 字段里。解密链路(见 `bridge/lib/cenc.js`)
按此分支处理:

1. `entries.db`(LMDB)按 `trackId` 定位缓存条目 → `chunkId` + `encrypt_info`
2. 若条目标记加密:`bridge/lib/cenc.js` 的 `decodeSpadeA(spade_a)` 用纯 JS 解出
   AES-128 密钥(与客户端 `device.node` 的 `decodeSpade` 结果一致),按 MP4 `senc`
   盒子的 IV/子样本表逐样本 AES-CTR 解密
3. `stripEncryptionBoxes` 原地改写:`enca`→`mp4a`,`sinf`/`senc`/`saio`/`saiz`/`pssh`
   改为 `free`,大小与偏移不变,输出即标准 M4A(moov 在 mdat 前)。
   只有导出转码/写标签(320k MP3、FLAC 等)才用 ffmpeg

> 解密不依赖官方客户端的原生模块,也不需要 ffmpeg。CDN 下载的加密流由主服务
> 进程内直接调用 `decryptMp4` 解密,不开子进程,所以安卓(nodejs-mobile 无法
> 起 Node 子进程)也能解密下载。

扫描稳定性:`entries.db` 被客户端持有时 lmdb 打开可能中断,因此每次扫描都在
fork 子进程中对文件快照进行(10 秒 TTL 内并发共享同一快照,结果按 key 去重
合并 5 秒),子进程崩溃自动换新快照重试。

## 逐字歌词格式

客户端随 `track_v2` 下发 K 歌 LRC:每行 `[startMs,durMs]` 后跟逐字标签
`<offsetMs,durMs,0>字`,翻译是时间戳对齐的普通 LRC 块(按毫秒配对,
不自行推算偏移)。`server.mjs` 解析为 v2 JSON(`lines[].words[]`)与标准
LRC 双格式,resolve 成功即落盘,面板打开毫秒级命中;部分歌曲只有普通
`[mm:ss.xx]` LRC,同样支持。

本地歌词文件与在线歌词共用同一套解析器(`lyrics.mjs`),支持普通/增强
LRC、WebVTT、TTML、QRC、YRC、KRC。缓存库中的同名文件优先于在线结果:

```text
stores/<库>/<trackId>.lrc
stores/<库>/lyrics/<trackId>.ttml
stores/<库>/<trackId>.t.lrc        # 翻译/第二语言
```

歌单包(ZIP)导出/导入会把这些 sidecar 一起打包;tar 备份因为复制整个
库目录,也会自然带上。

每首歌的歌词时间轴偏移存在前端 `localStorage`(`qsyy-lyricOffsets`),
不写回音频或歌词文件。当前播放状态通过 `POST /api/now-playing` 推给服务端,
`/obs.html`、`/obs-stage.html`、`/obs-card.html` 与 `/api/lyrics/current` 读取同一份快照。

## 性能设计

- **API keep-alive 连接池**(API / CDN 分池)+ 歌单 API 30/60/90 秒短缓存,
  「同步收藏」带 `fresh=1` 强制直连
- **LMDB 快照共享**:复制 entries.db 是开销大头,10 秒 TTL 内并发扫描共享同一快照,
  扫描结果再按 key 去重合并 5 秒;`cache-status` 按 id 粒度命中,翻页回访零子进程
- **解密并发治理**:上限 2、按 trackId 去重,成功结果按 chunkId 记忆避免重复解密
- **下载双车道**:播放专用道 + 后台道(总并发 2),批量缓存永不饿死正在点的歌;
  全新下载走 4 段并行分块,断点续传保持单流
- **SSE 脏门控**:进度推送只在有下载活动时触发,空闲 CPU 趋零;
  任务事件流 push-on-change,无周期性全量序列化
- **歌词随解析落盘**:resolve 成功即持久化 v2 歌词,面板打开即毫秒级磁盘命中
