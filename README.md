<p align="center">
  <img alt="Vinyl Together" src="public/logo.svg" width="80">
</p>

<h1 align="center">Vinyl Together</h1>

<p align="center">
  在线多人同步听歌平台 -- 创建房间，邀请朋友，一起实时听同一首歌。基于 <a href="https://github.com/Yueby/music-together">Music Together</a> 项目二次开发
</p>

<p align="center">
  <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/dsdioV/vinyl-together/stargazers"><img src="https://img.shields.io/github/stars/dsdioV/vinyl-together?style=flat&logo=github" alt="Stars"></a>
  <a href="https://github.com/dsdioV/vinyl-together/network/members"><img src="https://img.shields.io/github/forks/dsdioV/vinyl-together?style=flat&logo=github" alt="Forks"></a>
  <a href="https://github.com/dsdioV/vinyl-together/issues"><img src="https://img.shields.io/github/issues/dsdioV/vinyl-together?style=flat&logo=github" alt="Issues"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/dsdioV/vinyl-together?style=flat" alt="License"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white" alt="React">
  <img src="https://img.shields.io/badge/Vite-7-646CFF?logo=vite&logoColor=white" alt="Vite">
  <img src="https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?logo=tailwindcss&logoColor=white" alt="Tailwind CSS">
  <img src="https://img.shields.io/badge/Socket.IO-4-010101?logo=socketdotio&logoColor=white" alt="Socket.IO">
  <img src="https://img.shields.io/badge/Express-4-000000?logo=express&logoColor=white" alt="Express">
  <img src="https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white" alt="Docker">
</p>

## 功能特性

- **实时同步播放** -- 基于 NTP 时钟同步 + 定时执行，延迟极低
- **多平台音源** -- 支持网易云音乐、QQ 音乐、酷狗音乐、哔哩哔哩搜索与播放
- **Apple Music 风格歌词** -- 逐词高亮动画歌词，桌面端/移动端自适应
- **主题与背景定制** -- 内置 8 套深浅主题（午夜、深海、森野、落日、薰衣草、樱花、晴空、抹茶）；背景支持专辑流体、8 款氛围渐变、自定义图片（本地上传或图片链接，可调模糊与暗化遮罩）和纯色，首页与房间同步应用并自动适配文字明暗
- **VIP 歌曲支持** -- 网易云 QR 登录贡献 Cookie，解锁 VIP 曲目
- **权限管理 (RBAC)** -- 房主 > 管理员 > 普通成员，细粒度权限控制
- **投票系统** -- 普通成员通过投票控制切歌、暂停等操作
- **播放模式** -- 顺序播放、单曲循环、列表循环、随机播放
- **播完自动移出** -- 歌曲播完后自动从队列移除，避免少数歌曲反复循环（房主可选）
- **默认播放列表** -- 队列为空时从指定歌单随机补充（房主可设置）
- **按 ID / 链接精确查找** -- 支持平台 ID 与官方链接；酷狗单曲支持 `#短码` 和 `#hash=` 链接，哔哩哔哩支持 BV 号 / av 号 / 视频链接
- **点赞模式** -- 点赞数高的歌曲优先播放（需开启自动移出）
- **长歌单浏览与搜索** -- 外部歌单分段加载并支持最多 10,000 首的全量搜索；默认队列及单次导入上限为 1,000 首，房主可将队列上限调整至 8,192 首
- **本地音频共享** -- 房间成员可上传受支持的音频，服务端按房间音质处理后加入队列；文件仅在房间生命周期内保留
- **房间重启持久化** -- 服务端自动将房间设置、歌单、默认播放列表、点赞与聊天记录持久化到磁盘；重启后恢复为暂停状态，不持久化平台登录 Cookie
- **实时聊天** -- 房间内文字聊天，支持系统消息
- **角色宽限期** -- 特权用户断线后保留角色 30 秒，重连自动恢复
- **移动端适配** -- 响应式设计，横竖屏自动切换布局

## 主题与背景

点击首页右上角或房间顶栏的调色板按钮（房间内也可从「设置 → 外观」进入）即可打开外观设置：切换配色主题、选择背景来源、上传本地图片或粘贴公开图片链接，并调节图片模糊与暗化遮罩。所有外观设置即时生效、仅保存在当前浏览器，不会同步给房间内其他成员；支持一键恢复默认外观。上传的背景图片保存在浏览器 IndexedDB 中，不会上传到服务器。

## 快速开始

### 环境要求

- Node.js >= 22
- pnpm >= 10

### 安装与开发

```bash
git clone https://github.com/dsdioV/vinyl-together.git
cd vinyl-together
pnpm install
pnpm dev
```

需要自定义服务端环境变量时，请将根目录 [.env.example](.env.example) 复制为 `packages/server/.env` 并按注释填写。

前端: http://localhost:5173 | 后端: http://localhost:3001

## 部署

Docker 单镜像部署：

```bash
IDENTITY_SECRET="$(openssl rand -hex 32)"
docker run -d --name vinyl-together --restart unless-stopped \
  -p 3001:3001 \
  -v vinyl-data:/app/data \
  -e IDENTITY_SECRET="$IDENTITY_SECRET" \
  ghcr.io/dsdiov/vinyl-together:latest
```

> 如果宿主机 `3001` 端口已被占用，修改 `-p 宿主机端口:容器端口` 左侧端口即可，例如 `-p 8080:3001`。
> 挂载 `-v vinyl-data:/app/data` 后，容器重启或重建都会保留房间快照与本地音频文件。

默认自动模式下，前端会按当前访问地址自动连接后端；服务端默认开放所有来源访问，并根据当前请求协议自动决定 cookie 是否带 `Secure`。

生产环境必须设置至少 32 个字符的随机 `IDENTITY_SECRET`。它同时保护身份 cookie 和本地音频签名 URL；上例生成的值会保存在容器配置中，后续重启无需重新生成。

**需要显式限制来源时，再配置 `CLIENT_URL`：**

```bash
IDENTITY_SECRET="$(openssl rand -hex 32)"
docker run -d --name vinyl-together --restart unless-stopped \
  -p 3001:3001 \
  -v vinyl-data:/app/data \
  -e IDENTITY_SECRET="$IDENTITY_SECRET" \
  -e CLIENT_URL=https://music.example.com \
  ghcr.io/dsdiov/vinyl-together:latest
```

> `CLIENT_URL` 现在主要用于显式白名单模式或前后端分离部署；默认自动模式下通常不再需要手动设置。
>
> 如果你通过 Nginx / Caddy / 1Panel / Lucky 等反向代理暴露 HTTPS，请确保代理正确透传 `X-Forwarded-Proto`，否则服务端无法自动判断应该下发 Secure cookie。

push 到 main 后由 GitHub Actions 自动构建并推送镜像（见 [build.yml](.github/workflows/build.yml) 与 [ci.yml](.github/workflows/ci.yml)）。

房间持久化默认开启（快照位于 `/app/data/rooms-snapshot.json`，本地音频位于 `/app/data/local-audio`，镜像已内置 FFmpeg/FFprobe）；重启后房间恢复为暂停状态，不持久化平台登录 Cookie。完整环境变量说明见 [.env.example](.env.example)。

## 项目结构

```
packages/
  client/   -- 前端 React 应用
  server/   -- 后端 Node.js 服务
  shared/   -- 共享类型、常量与权限定义
```

## 致谢

| 库                                                                                            | 说明               |
| --------------------------------------------------------------------------------------------- | ------------------ |
| [Howler.js](https://github.com/goldfire/howler.js)                                            | Web 音频播放       |
| [Apple Music-like Lyrics](https://github.com/Steve-xmh/applemusic-like-lyrics)                | 歌词组件 (GPL-3.0) |
| [Meting](https://github.com/metowolf/Meting)                                                  | 多平台音乐 API     |
| [NeteaseCloudMusicApi Enhanced](https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced) | 网易云音乐 API     |
| [CASL](https://github.com/stalniy/casl)                                                       | 权限管理           |
| [Zustand](https://github.com/pmndrs/zustand)                                                  | 状态管理           |
| [shadcn/ui](https://github.com/shadcn-ui/ui)                                                  | UI 组件库          |
| [Motion](https://github.com/motiondivision/motion)                                            | 动画库             |
| [qq-music-download](https://github.com/tooplick/qq-music-download)                            | QQ 音乐登录参考    |

## 协议

[AGPL-3.0](LICENSE)
