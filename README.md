<div align="center">

# Antigravity Family Hub

**跨平台（Windows + macOS）Google Antigravity 家庭组用量集中监控与配额对账系统**

基于 [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor) 最小侵入式二次开发 · 零外部依赖 Python/SQLite 服务端 · 现代亮色可视化看板

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Client-Windows%20%7C%20macOS%20%7C%20Linux-2563eb?style=flat-square)](#支持客户端)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero%20npm%20%2F%20Zero%20pip-16a34a?style=flat-square)](#快速部署服务端)

![Dashboard Preview](docs/preview.png)

<sub>▲ 内置 <code>?demo=1</code> 合成数据演示视图（不含任何真实用户数据）</sub>

</div>

---

## 为什么做这个项目？

使用 **Google 家庭组** 共享 **Google Antigravity** 额度时，官方并不支持按家庭成员查看各自的用量明细：
- 单机插件只能看到自己用了多少、以及“外部一共消耗了多少”，无法得知**具体是哪位成员在什么时候消耗了多少额度**；
- 社区已有的家庭监控方案多为独立 Windows `.exe` 后台程序，**不支持 macOS**，且容易被杀毒拦截或忘记启动。

**Antigravity Family Hub** 直接基于社区成熟开源插件 [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor) 做最小侵入式扩展：
- **天然跨平台、随客户端自启**：纯 Node.js 零外部依赖，通过 Antigravity 原生插件/Sidecar 机制运行，**Windows 与 macOS 开箱通用**，打开客户端即自动运行；
- **全场景客户端覆盖**：支持 **Antigravity 2.0 桌面端**、**Antigravity IDE**、**`agy` CLI**，并额外兼容 **T3 Code（`antigravity-acp` 隔离目录）** 与 **Pi Desktop**；
- **一键生成成员专属安装包**：一条命令为每位家庭成员生成内置独立 Token 的专属 `.zip`，成员直接丢给 AI 一句话即可自动完成安装，免手填任何配置；
- **极简轻量服务端**：Python 3.12 标准库 + SQLite（WAL 模式），**零 `pip` 依赖**，常驻内存 `< 20 MB`，单文件现代亮色 Web 看板。

---

## 隐私与防封号安全边界

1. **零额外 Google 请求（防封号）**：不做 API 反代/中转、不做多账号轮询，完全复用插件在本地已算好的只读统计结果。
2. **绝不上传敏感内容**：**绝不读取或上传**任何对话内容、Prompt、代码片段、本地工作区路径、Google 邮箱或 OAuth 登录凭据。
3. **仅上报纯数字脱敏聚合**：
   - 成员配置名、匿名设备指纹（`sha256` 截断）、操作系统类型与心跳时间；
   - 今日 / 本周 / 近 30 天及分小时的调用次数、Token（Input / Output / Cache Read / Thinking）与等效 API 费用；
   - 当前观测到的共享配额池（`Gemini` / `Claude & GPT`）5h 与周限剩余百分比及重置倒计时。
4. **默认关闭插件自动更新**：魔改版默认将 `pluginUpdateMode` 设为 `off`，防止上游自动更新覆盖家庭上报模块。

---

## 核心看板能力

- **成员费用占比环形图 & 专属色彩编码**：每位成员拥有全局统一的专属配色，贯穿筛选胶囊、环形图、分小时堆叠柱与排行表。
- **共享额度池校准、分色堆叠水位 & 未归因缺口识别**：自动通过连续采样窗口的中位数校准整池等效容量，按校准满池独立计算每位成员的 `5h %` 与 `周 %`（**绝不将未上报消耗强行摊派到在线成员头上**）；多出的官方掉血自动以红白斜纹段标出 **「未归因/未上报缺口」**，并在持续异常或不同成员读数冲突（差 `>10%`）时触发顶部预警。
- **跨零点持久化小时账本**：服务端持久化 `hourly_history` 小时表，跨 `00:00` 零点与跨 5 小时重置窗口依然精准衔接，避免统计归零断层。
- **今日分小时活跃堆叠柱状图**：按小时分色堆叠展示各成员消耗，悬停或点击柱子即可查看该小时谁在高频调用。
- **单人聚焦筛选 & 手机端自适应**：点击任意成员即可一键联动过滤 KPI、分小时柱状图、模型分布与每日趋势；手机/微信内打开自动切换为竖屏卡片，免左右滑动。
- **内置 `?demo=1` 演示模式**：访问 `https://你的域名/?demo=1` 免登录即可查看合成演示数据。

---

## 目录结构

```text
.
├── plugin-src/                  # 基于 antigravity-usage-monitor 扩展的插件源码
│   ├── family-report.example.json
│   └── sidecars/panel/
│       ├── bridge-daemon.mjs    # 接入 CLI / IDE / ACP 守护上报
│       └── backend/
│           ├── family-reporter.mjs  # 新增：脱敏定时上报模块（含多进程防重）
│           ├── sidecar-worker.mjs   # 接入 Desktop 2.0 Sidecar 上报
│           └── config.mjs           # 新增：自动发现 T3 Code (antigravity-acp) 目录
├── server/                      # 零依赖 Python 3.12 + SQLite 服务端
│   ├── app.py                   # HTTP API + SQLite 存储 + 签名 Cookie 登录鉴权
│   ├── web/index.html           # 单文件现代亮色响应式 Web 看板
│   └── config.example.json      # 服务端配置模板
├── scripts/
│   ├── pack-members.mjs         # 一键生成服务端配置 + 每位成员专属 ZIP 安装包
│   └── install-vps.sh           # Ubuntu / Debian systemd 一键部署脚本
├── members-config.example.json  # 家庭成员与服务端地址总配置模板
├── Dockerfile                   # Docker 镜像构建文件
└── docker-compose.yml           # Docker Compose 一键编排
```

---

## 快速开始

### 第一步：生成成员专属安装包与服务端配置

在本地电脑（需安装 Node.js 18+）克隆本仓库：

```bash
git clone https://github.com/limaoswag/antigravity-family-hub.git
cd antigravity-family-hub
```

直接运行打包脚本（首次运行会自动生成带随机强密码和随机 Token 的 `members-config.json`）：

```bash
node scripts/pack-members.mjs
```

打开生成的 `members-config.json`，将 `serverUrl` 改为你的服务器域名/地址（例如 `https://monitor.example.com`），按需修改 `dashboardPassword` 和成员昵称 `name`，然后**再运行一次**：

```bash
node scripts/pack-members.mjs
```

执行完成后会自动输出两份产物：
1. `server/config.json`：已同步好所有成员 Token 哈希与看板密码的服务端配置；
2. `dist-zips/usage-monitor-<编号>-<成员名>.zip`：每位家庭成员专属的跨平台安装包（Windows / macOS 解压即用）。

---

### 第二步：快速部署服务端（二选一）

#### 方式 A：Ubuntu / Debian 原生一键部署（推荐，常驻内存 < 20MB）

将仓库（连同生成的 `server/config.json`）上传至你的服务器后执行：

```bash
bash scripts/install-vps.sh
```

脚本会自动创建 `/opt/agy-family-hub`、写入 `systemd` 守护服务 `agy-family-hub` 并设置开机自启（默认监听 `127.0.0.1:7870`）。随后用 Nginx / Caddy 或 Cloudflare Tunnel 反代 `127.0.0.1:7870` 并配置 HTTPS 即可。

#### 方式 B：Docker Compose 一键启动

```bash
docker compose up -d --build
```

> **提示**：可在 `server/config.json` 中可选配置 `"startDate": "YYYY-MM-DD"` 与 `"startHour": "06:00"`，用于清空历史旧账、严格从指定重置时间点起算。

---

### 第三步：分发给家庭成员（Windows & macOS 10 秒安装）

将 `dist-zips/` 下对应的专属 `.zip` 私发给对应家庭成员（**每人一个独立包，请勿混用**），成员只需：

1. 将收到的 `.zip` 保存到电脑（如「下载」文件夹）。
2. 打开 **Antigravity 客户端**，直接把下面这句话发给 AI：

```text
帮我把我刚下载的 usage-monitor 压缩包解压安装到 ~/.gemini/config/plugins/usage-monitor，确保目录里有 plugin.json 和 family-report.json，如果有旧版直接覆盖。
```

3. **完全退出并重启一次 Antigravity 客户端**即可生效（后台每 5 分钟自动静默上报一次，插件根目录下的 `.family-report-status.json` 可随时查看最近一次上报结果）。

> **T3 Code 用户说明**：插件已内置自动扫描 `~/.t3`、`~/.t3code`、`~/Library/Application Support/T3 Code`、`%APPDATA%/T3 Code` 等常见路径下的 `antigravity-acp` 目录；若自定义在其他位置，可在 `family-report.json` 的 `"extraAppDataDirs": ["/完整路径/antigravity-acp"]` 中显式指定。

---

## 致谢与开源协议

- 本项目客户端插件部分基于 [**`yuhuan-dev/antigravity-usage-monitor`**](https://github.com/yuhuan-dev/antigravity-usage-monitor) 二次开发，特此感谢原作者优秀的零依赖跨端架构设计！
- 服务端共享额度池中位数校准、多成员读数冲突检测与未归因缺口预警逻辑参考并借鉴了 [**`yatools/agy-family-monitor`**](https://github.com/yatools/agy-family-monitor)（MIT License）的监控对账设计，特此致谢！
- 遵循上游开源协议，本项目整体以 [**GNU General Public License v3.0 (GPL-3.0)**](LICENSE) 协议开源发布。
