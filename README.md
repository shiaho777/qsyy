<div align="center">

# qsyy

**汽水音乐第三方 Web 播放器 · 全端可用**

浏览并播放你的汽水音乐收藏 · 本地缓存直读 · 在线播放 · 逐字歌词 · 音效 · 下载

[![GitHub stars](https://img.shields.io/github/stars/shiaho777/qsyy?style=social)](https://github.com/shiaho777/qsyy/stargazers)
[![License](https://img.shields.io/badge/license-GPL--3.0%20%2B%20NC-blue)](./app/LICENSE)
[![Platform](https://img.shields.io/badge/platform-Web%20%7C%20macOS%20%7C%20Windows%20%7C%20Android-9cf)](#全端支持)
[![PWA](https://img.shields.io/badge/PWA-%E5%8F%AF%E5%AE%89%E8%A3%85-5A0FC8)](#快速开始)

</div>

<p align="center">
  <img src="docs/assets/screenshot-main.png" alt="qsyy 主界面:左侧歌单侧栏,中间收藏列表,底部播放条,深色主题" width="920">
</p>

---

## 核心功能

### 音效引擎:官方 DSP 链,浏览器实时渲染

qsyy 不做"模拟 EQ",而是**直接解析官方下发的音效配置,在浏览器里重建同一条 DSP 链**。官方 `track_v2` 接口随每首歌下发 `audio_effects` 配置(增益 / 参量 EQ / 动态压缩 / 声场展宽 / 卷积混响 / 前瞻限幅器),前端逐节点映射为 Web Audio 原生节点:

- 参量 EQ → `BiquadFilter` 链(LowShelf / Peaking / HighShelf,逐频段还原 Q 值与增益)
- 动态范围压缩 → `DynamicsCompressor`(阈值、拐点、比率、启动 / 释放时间全部按配置还原,含 makeup gain)
- 声场展宽 → 中 / 侧(M/S)矩阵拆分,side 通道按宽度系数增益后合回
- 卷积混响 → 按配置的 rt60 生成双声道脉冲响应,`ConvolverNode` 干湿比混合
- 前瞻限幅器 → 高比率压缩器保护输出不削波

两种用法:**智能音效**——汽水服务端为当前这首歌逐曲调校的配置,点开即用,和客户端听到的完全一致;**预置音效**——超重低音 / 清澈人声 / 现场 / 摇滚 / 黑胶 / 动感电音 / 360 环绕,官方同款目录,本地实时渲染。切歌时音效自动跟随(新歌不可用则自动关回原声),整条链热插拔不断流,加载失败自动回落原声并提示。

### 音质:从缓存到下载,逐曲可选

- **播放**:缓存扫描按音质优先级排序(无损 → Hi-Res → 空间音频 → 极高 → 高 → 标准),同曲多音质条目自动选最优;在线播放则从签名直链中按码率挑最高一档。
- **下载**:无损音质 / Hi-Res / 空间音频 / 极高音质 / 高音质 / 标准音质六档逐曲可选,与客户端音质体系一一对应;试听片段会自动识别并走在线通路拿完整版,避免 30 秒假无损。

### 下载与转码:源文件或任意格式

- **源文件**保留原始音频编码，重新封装为 M4A 或 MP4，并写入专辑封面。
- **转码**支持 M4A（AAC 256k）、MP3（320k）、FLAC、WAV 和 OGG（Vorbis q5）。优先使用系统 FFmpeg，未安装时使用内置的 WebAssembly 版本。
- **专辑封面**随单曲和批量下载自动嵌入。应用会从歌单、缓存库、歌曲详情或源文件中查找封面。导出后会读回音频和封面，校验通过才保存成品。找不到封面或转码失败时，下载列表会显示原因，可刷新歌单后重试。部分播放器不显示 WAV 的 ID3 封面。
- 批量下载当前列表、单曲下载、失败重试、输出目录一键打开。

### 缓存机制:三层设计,是本项目的核心

**第一层:客户端缓存直读。** 汽水客户端把已播歌曲缓存在 `LunaCacheV2`,qsyy 直接读它的索引库 `entries.db`(LMDB):按 `trackId` 定位缓存条目拿到 `chunkId`,校验 `.bin` 文件头(`ftyp` 盒)与尺寸后流式播放。多数条目是明文 M4A,可直接播;加密条目走 CENC 解密——解析 MP4 的 `senc` / `stsz` / `stco` / `stsc` 采样表,用纯 JS 从 `spade_a` 密钥材料解出 AES-128 密钥(不依赖客户端原生模块),逐样本(含子样本明密文交错表)AES-128-CTR 解密,再原地把加密描述盒改回明文格式(`enca`→`mp4a`,`sinf`/`senc`/`saio`/`saiz` 改为 `free`),文件大小和偏移不变,不需要 ffmpeg。整个过程只读客户端文件,不修改、不干扰客户端。

扫描的稳定性是专门处理过的:`entries.db` 会被客户端持续写入,直接打开可能失败,因此每次扫描都 fork 子进程对文件快照进行,10 秒 TTL 内的并发请求共享同一份快照,结果按 key 去重合并;子进程崩溃自动换新快照重试。列表页的批量状态查询按曲目 id 粒度缓存,翻页回访不再触发子进程。

**第二层:播放即缓存(增量库)。** 未缓存的歌曲在线播放时,边播边把 CDN 流落盘为 qsyy 自己的增量缓存:`.part` 分段写入、元数据按 400ms 节流落盘、中断后断点续传;下满即自动解密转正为 `.m4a`。下次播放秒开,不再回源。缓存库支持多套切换、曲目明细、按 trackId 清理、tar 一键备份与导入(流式解包,路径穿越安全)。

**第三层:双车道下载调度。** 所有下载(在线播放的自动缓存、批量缓存、手动下载)进入统一队列,总并发 2,分成两条车道:**播放专用道**保证用户刚点的歌永远不被批量任务饿死;**后台道**消化批量任务;排队的后台任务可随时升级到播放道。全新下载走 4 段并行分块(单连接 CDN 吞吐是瓶颈,分片通常缩短 3–4 倍等待),断点续传保持单流以兼容既有 `.part` 字节。

三层叠加的效果:**听过的歌零等待,没听过的歌边下边听,批量缓存不打断正在点的歌**。底部状态栏实时显示缓存总量,每首歌的缓存进度通过 SSE 推送(脏门控:空闲时零序列化、零推送)。

### 逐字歌词

官方 K 歌格式逐字还原:每行 `[startMs,durMs]` 后跟逐字时间标签,前端逐字渐变高亮、平滑滚动居中、点击任意字跳转;翻译行按毫秒与原文对齐同步显示。歌词随播放解析落盘,面板打开即毫秒级命中。

歌词不只来自汽水:缓存库/导入包可以在音频旁放同名的 `.lrc` / `.vtt` / `.ttml` / `.qrc` / `.yrc` / `.krc` 文件(也支持 `lyrics/` 子目录和 `.t.lrc` 翻译),优先于在线歌词;歌单包导出/导入会把这些歌词一起带走。面板里的 `−` / `＋` 可以按 0.5 秒微调时间轴,每首歌单独记住偏移,`[` / `]` 也能调整。

桌面版另有**桌面歌词**:透明置顶悬浮窗,与主窗口共用同一条时间轴逐字填色,有翻译时第二行显示翻译;悬停出现切歌 / 暂停 / 字号控制条,锁定后鼠标穿透。开关、位置与锁定状态跨启动保留。

侧栏底部的 **OBS** 入口打开 `/obs.html`,现在指向 **Folia Tilt 移植版**:独立 AGPL-3.0 模块 `obs-folia/`,按 Folia 的 Tilt 源码逻辑保留 1–4 行概率切分、随机倾斜段、字符上下交替、逐段显示和逐字 sine 脉冲;背景直接移植 Folia 的 `FluidBackground`:封面解码后模糊、叠加主题色渐变与封面色调,不再自己画三角/十字/粒子/波浪;歌词层保留 Folia Tilt 原动画;底部播放器按 Folia 的悬浮胶囊移植:悬停展开、点击固定,含播放/暂停、上一首/下一首、进度拖动、随机/循环、音量与播放队列,控件通过 `POST /api/player/control` 驱动主页面里真正持有 `<audio>` 的播放器。源码与构建产物在 `obs-folia/` 和 `public/obs-folia/`,构建:`cd obs-folia && npm install && npm run build`。参数:`?tilt=1`(强制每行都有倾斜段)、`?tilt=0.35`(Folia 默认概率)、`?bg=transparent`、`?pill=0`(隐藏播放器)、`?controls=open`(默认展开)、`?controls=0`(隐藏控件)、`?accent=hex`。

需要 qsyy 自研的全屏舞台时用 `/obs-stage.html`(Lumi / Tilt / Pendolo 三套主题);需要底部字幕条 / 直播叠加时用 `/obs-card.html`(Aurora / Neon / Mirror)。`/obs.html` 会自动跳到 `/obs-folia/`。

### 睡眠定时器

播放栏的月亮按钮可以设置 15/30/45/60/90 分钟定时器;到点后音量在 30 秒内渐出并暂停,期间手动播放或调音量会取消渐出。适合睡前听歌。

## 快速开始

**客户端安装**(推荐):从 [Releases](https://github.com/shiaho777/qsyy/releases/latest) 下载对应平台的安装包,每次发布均附带更新日志:

| 端 | 产物 |
|----|------|
| macOS | `qsyy-x.y.z-arm64.dmg` / `.zip` |
| Windows | `qsyy-setup-x.y.z.exe`(NSIS 安装器,由维护者构建附加到 Release) |
| Android | `qsyy-x.y.z.apk`,安装后在手机本机打开,不用填地址。汽水是另一个 App(独立 Linux UID),不能像 Mac 那样直接读同一用户目录;可扫码或授权汽水数据目录 |

桌面端和 Android 都在本机内嵌同一服务端。电脑上的浏览器另开局域网访问时,
仍可设 `QSYY_HOST=0.0.0.0`。

**源码运行**:

```bash
git clone https://github.com/shiaho777/qsyy.git
cd qsyy

npm install --prefix app/bridge    # 安装依赖(含 lmdb 原生模块)
npm run standalone                 # → http://127.0.0.1:18790
```

打开浏览器访问 `http://127.0.0.1:18790`,登录态会自动从本机客户端读取,无需任何配置。

**Docker**(扫码在线播放;容器里没有汽水客户端,不能直读本地缓存):

```bash
docker compose up --build
# → http://127.0.0.1:18790
```

侧栏点「扫码登录」,用汽水音乐 App 扫一次。会话和增量缓存写在数据卷里。导入歌单包后,库里的本地音频不登录也能播。镜像定义见 [Dockerfile](./Dockerfile) 与 [docker-compose.yml](./docker-compose.yml)。发版时由 GitHub Actions(`.github/workflows/docker.yml`)自动构建 `amd64` + `arm64` 镜像并推送 `ghcr.io/shiaho777/qsyy:vX.Y.Z` 与 `:latest`。本地调试仍可直接构建:

```bash
docker build -t ghcr.io/shiaho777/qsyy:local .
```

**环境要求**

| 依赖 | 说明 |
|------|------|
| Node.js 18+ | 服务端运行时 |
| ffmpeg | 可选，安装系统版本可以加快转码，应用自带备用转码器 |
| 汽水音乐客户端 | 同机已安装并登录过一次(只读复用其会话与缓存) |

**常用环境变量**(全部可选,完整列表见[平台文档](./app/PLATFORM-macOS.md#环境变量))

| 变量 | 默认 | 说明 |
|------|------|------|
| `QSYY_PORT` | `18790` | 服务端口 |
| `QSYY_HOST` | `127.0.0.1` | 设为 `0.0.0.0` 开放局域网访问(手机 / 平板) |
| `QSYY_DOWNLOAD_DIR` | `~/Downloads/qsyy` | 下载输出目录 |
| `QSYY_CACHE_DIR` | 客户端缓存位置 | LunaCacheV2 缓存目录覆盖 |
| `FFMPEG_PATH` | 自动查找 | ffmpeg 可执行文件路径 |

## 快捷键

| 按键 | 功能 |
|------|------|
| `空格` | 播放 / 暂停 |
| `←` / `→` | 快退 / 快进 5 秒 |
| `↑` / `↓` | 音量 ±5% |
| `⌘K` / `Ctrl+K` | 打开命令面板（搜索歌曲 / 歌单 / 缓存库 / 命令） |
| `[` / `]` | 歌词提前 / 延后 0.25 秒 |

系统媒体键(播放 / 暂停 / 上一首 / 下一首 / 拖动进度)通过 MediaSession 全端可用;输入框聚焦时快捷键自动让位。

## 全端支持

qsyy 本质是一个 Web 应用——**任何有现代浏览器的设备都可以访问它**,手机 / 平板 / 电脑通用。服务端支持 macOS / Windows,自动定位客户端安装与缓存位置。

| 端 | 状态 |
|----|------|
| 浏览器(PWA) | 开箱即用,任何设备 |
| macOS | 客户端(dmg/zip)+ 服务端,缓存直读 + 在线播放 |
| Windows | 客户端(NSIS/zip)+ 服务端,缓存直读 + 在线播放 |
| Android | 客户端(apk)或浏览器 / PWA,移动端 UI + 在线播放 |

局域网访问(手机连同一 Wi-Fi):

```bash
QSYY_HOST=0.0.0.0 npm run standalone
# → [qsyy] LAN: http://192.168.x.x:18790
```

移动端为响应式 UI(≤720px 抽屉侧栏、紧凑播放条、触控目标加大),PWA 安装后获得独立全屏窗口;所有流式接口支持 Range,进度拖动在移动浏览器上表现一致。

## Roadmap

- [x] macOS 缓存直读 + 零登录在线播放
- [x] Windows 平台适配(客户端自动定位、Cookie 读取、签名库加载)
- [x] Android 移动端适配(响应式 UI、抽屉侧栏、PWA 安装、LAN 访问)
- [x] 三端客户端发版(macOS dmg / Windows NSIS / Android apk,tag 自动构建)
- [x] 歌单导入 / 导出(zip 歌单包,携带歌词 sidecar)
- [ ] 更多音效与可视化

欢迎通过 Issue / PR 参与共建!

## 架构

```
┌──────────────────────────────────────────────────┐
│            浏览器 / PWA(全端,任何设备)             │
│    原生 JS 前端 · 虚拟化列表 · 逐字歌词 · Web Audio  │
└─────────────────────┬────────────────────────────┘
                      │ HTTP / SSE
┌─────────────────────▼────────────────────────────┐
│           standalone server(Node.js)             │
│  官方 API 代理 · 流式播放(Range)· 增量缓存 · 下载   │
├────────┬──────────────┬──────────────┬───────────┤
│ 签名子进程│  缓存扫描子进程 │   ffmpeg      │ 扫码登录   │
│(客户端   │ (LMDB 快照 +  │ (导出转码 /   │(签名库缺失 │
│ 网络栈)  │  CENC 解密)   │  写标签)      │  时兜底)   │
└────────┴──────────────┴──────────────┴───────────┘
```

一条歌曲请求的通路(`GET /api/stream/:id`):

```
本地缓存命中?──是──▶ 按需 CENC 解密(并发上限 2)──▶ 流式响应
      │否
      ▼
在线通路(ttnet 签名直链或扫码网页会话)
      │  后台同步下载为增量缓存(播放专用道,永不排队饿死)
      ▼
边下边播 + Range 随意拖动,下次秒开
```

在线直链由常驻签名子进程解析:按序加载客户端自带的 mssdk 签名库与 cronet 引擎,复用客户端网络栈调用 `track_v2`,以客户端登录态拿到签名 CDN 直链;子进程崩溃自愈,签名库缺失时自动降级扫码网页会话。认证、解密、歌词格式、HTTP API、性能设计的完整细节见 [app/PLATFORM-macOS.md](./app/PLATFORM-macOS.md)。

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=shiaho777/qsyy&type=Date)](https://star-history.com/#shiaho777/qsyy&Date)

## 隐私与网络请求

**零遥测、零广告、零账号注册。** 所有数据留在本机,以下是全部出站请求清单:

| 请求目标 | 用途 | 触发时机 |
|---|---|---|
| 汽水音乐官方 API / CDN | 歌单、播放直链、歌词、封面、音效配置 | 浏览与播放时(复用你本机客户端的登录态) |
| `github.com` / `api.github.com` | 检查新版本 | 启动后自动检查(可关)或手动点击 |
| `raw.githubusercontent.com` 及镜像(ghproxy / jsDelivr) | 社区 TTML 歌词兜底(amll-ttml-db,CC0) | 官方歌词缺逐字时间轴时;索引缓存 24h |

- 客户端 Cookie 仅在本机读取与使用,**不上传到任何第三方**;会话文件以 0600 权限落盘
- 缓存解密产物、歌词、设置全部存于本机缓存目录,歌单可导出为开放 zip 格式
- 服务默认只监听回环地址;`--host` 开放局域网是你的显式选择
- 安全漏洞上报见 [SECURITY.md](./SECURITY.md)

## 下载校验

每个 Release 附 `SHA256SUMS.txt`。下载后在安装包所在目录执行:

```bash
sha256sum -c SHA256SUMS.txt   # macOS: shasum -a 256 -c SHA256SUMS.txt
```

## 许可证

[GPL-3.0 + 非商业附加条款](./LICENSE) · [第三方许可清单](./THIRD-PARTY-LICENSES.md) · [贡献指南](./CONTRIBUTING.md) · 本项目与汽水音乐官方无关,请支持正版音乐。
