# design.md Studio

**把任意网站，蒸馏成 AI 可读的设计规范。**

输入一个网址，自动抓取页面的 HTML 与外链 CSS，提取配色、字体、字阶、间距、圆角、断点与组件信号，输出一份带证据与置信度的 Markdown 设计文档 —— 直接喂给 AI，让它按这套风格写页面。

[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020.svg)](https://workers.cloudflare.com)

[在线体验](https://design-md.traesite.cn) · [问题反馈](https://github.com/jiebingx-Byte/design-md-studio/issues)

![design.md Studio 界面截图](docs/screenshot.png)

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [功能特性](#功能特性)
- [快速开始](#快速开始)
- [部署到 Cloudflare](#部署到-cloudflare)
- [API 契约](#api-契约)
- [项目结构](#项目结构)
- [工作原理](#工作原理)
- [分析可信度](#分析可信度)
- [已知限制](#已知限制)
- [常见问题](#常见问题)
- [参与贡献](#参与贡献)
- [许可证](#许可证)

---

## 它解决什么问题

让 AI 按「某个网站的风格」写页面，通常要人肉拆解配色、字号、间距，再整理成提示词。这个过程既慢又容易失真。

本项目把这件事自动化：

1. 抓取目标页面的 HTML 与最多 8 个外链样式表；
2. 从真实 CSS 声明中收敛出设计令牌，而不是猜截图；
3. 生成结构化分析（结论 + 证据 + 置信度）和可直接复用的提示词；
4. 输出一份 Markdown，AI 拿到就能按这套规范实现界面。

全程不依赖浏览器渲染，也不调用任何大模型 API。

## 功能特性

| 能力 | 说明 |
| --- | --- |
| 配色提取 | 识别 canvas / surface / text / muted / border / accent 六类语义色，并按语义选择器加权排序 |
| 字体体系 | 字体栈、sans / serif / mono 分类、字号阶梯、常用字重 |
| 间距与形态 | 间距基数推断、圆角取值、投影、过渡时长 |
| 布局信号 | flex / grid 声明数量、媒体查询断点、容器最大宽度 |
| 组件信号 | 按钮、卡片、表单、导航、图片等结构计数 |
| 设计分析 | 9 个维度的结论，每条都附可测量证据与置信度，测不到的维度明确标注「未观察到」 |
| 样板间 | 用被分析站点自己的令牌渲染真实组件（按钮/卡片/输入框/字阶），可直观对照 |
| Markdown | 10 节文档 + YAML 头，含「可直接复用的提示词」段落 |
| 结果操作 | 一键复制、下载 `.md` |

## 快速开始

需要 Node.js 20 或更高版本。

```bash
git clone https://github.com/jiebingx-Byte/design-md-studio.git
cd design-md-studio
npm start
```

打开 <http://localhost:8000>，输入任意公开网址即可。

> 本地 `npm start` 使用 `server.js`（Node HTTP 服务）。Cloudflare 部署时不会使用它，只作为本地预览。

## 部署到 Cloudflare

项目同时提供 Worker 入口与静态资源，两种接入方式任选。

### 方式 A：单个 Worker（推荐）

`wrangler.toml` 已就位，`main = "worker.js"`，`public/` 作为静态资源绑定到 `ASSETS`。

```bash
npx wrangler login
npx wrangler deploy
```

也可以走 Git 集成：GitHub 仓库 → Cloudflare **Workers & Pages → Create → Workers → Import a repository**，部署命令填 `npx wrangler deploy`，之后推送到 `main` 自动发布。

> ⚠️ 必须选择 **Workers**，不要选 **Pages**。Pages 不读取这套 `wrangler.toml`，结果是页面能打开但 `/api/analyze` 返回 404。

### 方式 B：独立 API Worker

```bash
cp wrangler.api.toml.example wrangler.api.toml
npx wrangler deploy -c wrangler.api.toml
```

然后在 `public/index.html` 里注入 API 地址（`worker.js` 已开启 CORS）：

```html
<script>window.DESIGNMD_API_BASE = 'https://designmd-api.<你的子域>.workers.dev'</script>
```

`public/` 可部署到任意静态托管。

### 关于运行时额度

分析过程要在服务端解析最多 6 MB 的 CSS，属于 CPU 密集型任务：

- **Workers 免费版每请求只有 10 ms CPU**，实测不足以跑完（见[已知限制](#已知限制)）；
- **Workers Paid（$5/月）默认 30 秒 CPU**，可满足需求，无需改代码。

## API 契约

### `POST /api/analyze`

请求：

```json
{ "url": "https://linear.app" }
```

成功响应（200）：

```json
{
  "ok": true,
  "data": {
    "markdown": "---\nname: design-linear-app\n...",
    "model": { "palette": {}, "fonts": [], "analysis": {}, "coverage": {} },
    "meta": { "url": "", "finalUrl": "", "title": "", "host": "", "cssFiles": 6, "htmlBytes": 0 }
  }
}
```

失败响应：

```json
{ "ok": false, "error": "人类可读的原因" }
```

| 状态码 | 含义 |
| --- | --- |
| 200 | 分析成功 |
| 400 | 缺少 `url` 或请求体不是合法 JSON |
| 405 | 非 POST 请求 |
| 413 | 请求体过大 |
| 422 | 分析失败（地址非法、页面为空等） |
| 429 | 触发限流（每 IP 10 次/分钟，尽力而为） |
| 502 | 目标站点不可达（DNS / 连接超时 / 被拦截） |

`GET /healthz` 返回 `{ "ok": true }`，可用于探活。

## 项目结构

```
.
├── worker.js                  # Cloudflare Worker 入口：/api/analyze + 静态兜底
├── server.js                  # 本地预览用的 Node 服务（Cloudflare 不使用）
├── lib/
│   └── analyze.js             # 分析核心：抓取、解析、收敛、分析、生成 Markdown
├── public/                    # 静态前端
│   ├── index.html
│   ├── styles.css
│   └── app.js                 # 含轻量 Markdown 渲染器与样板间渲染
├── docs/
│   └── screenshot.png         # README 截图
├── wrangler.toml              # 方式 A 配置
├── wrangler.api.toml.example  # 方式 B 配置样例
├── LICENSE
└── package.json
```

`lib/analyze.js` 不依赖任何 Node 专属 API，Worker 与 Node 共用同一份实现。

## 工作原理

```
输入 URL
  → 抓取 HTML（跟随重定向、2 MB 上限、SSRF 防护）
  → 提取 title / description / lang / theme-color
  → 并行抓取最多 8 个外链 CSS + 内联 <style> + 内联 style 属性
  → 解析 CSS 声明：颜色、字体、字号、字号权重、间距、圆角、投影、动效、断点
  → 语义加权收敛出设计令牌（:root 权重 5，body/html 4，按钮/标题/卡片 3，其余 1）
  → 生成 9 个维度的设计分析（结论 + 证据 + 置信度）
  → 输出 Markdown（10 节 + YAML 头 + 提示词段）
```

时间预算是两层：服务端总预算 38 秒，前端 60 秒超时；抓取单次 15 秒，CSS 单次 6 秒。

## 分析可信度

不是所有站点都能被准确分析。为此每次结果都会带上置信度：

| 等级 | 判定条件 | 表现 |
| --- | --- | --- |
| 高 | 规则数 ≥ 40 且 CSS ≥ 10 KB | 各维度正常推断 |
| 中 | 规则数 < 40 或 CSS < 10 KB | 部分维度可能不完整 |
| 低 | 规则数 < 10 或 CSS < 400 B | 顶部黄条提示，所有维度降级 |

无法测量的维度（例如完全没有 `transition` 声明）不会臆测，而是写入「未观察到」列表。

## 已知限制

- **CPU 开销**：解析大体积 CSS 是本项目最大的成本。实测 50 KB CSS ≈ 5 ms、0.5 MB ≈ 34 ms、2 MB ≈ 59 ms（本地单线程，接近 Workers 的 CPU 计时口径）。免费版 10 ms 基本跑不动。
- **JS 渲染型站点**：服务端抓不到运行时注入的样式（CSS-in-JS、styled-components 等），此时覆盖率会降为 low 并在结果中说明。这是设计内的行为，不是 bug。
- **字体还原**：只读取字体栈，不下载字体文件。样板间里出现的是系统可用字体，属于近似渲染。
- **反爬站点**：Behance、Dribbble 等站点会直接拦截机房流量，返回连接超时或 403，无法分析。
- **限流非全局**：`429` 基于 Worker isolate 内存计数，多实例下实际阈值会放宽；需要精确限流请使用 Cloudflare Rate Limiting 规则。

## 常见问题

**Q：提示 `fetch failed` 或「连接目标站点超时」？**
目标站点在当前网络环境不可达，或被其安全策略拦截。换一个站点验证功能是否正常。

**Q：提示 `Unexpected end of JSON input`？**
响应体为空或被截断，通常是请求耗时超过网关限制。当前版本已加入空响应与解析失败的中文兜底提示。

**Q：Cloudflare 拖拽上传报「此上传程序暂不支持需要构建过程的项目」？**
拖拽入口只接受纯静态文件，检测到 `wrangler.toml` 就会拒绝。本项目需要 Worker 运行时，请改用 `npx wrangler deploy` 或 Git 集成。

**Q：换 favicon 后浏览器还是旧图标？**
浏览器缓存较顽固，强制刷新（Ctrl+F5）或换无痕窗口。

**Q：`git push` 报 403 或连接异常？**
检查是否配置了把 `github.com` 重写到镜像站的 `url.*.insteadOf`，镜像站通常不支持写操作。

## 参与贡献

1. Fork 本仓库并新建分支；
2. 修改后确保 `node --check` 通过，并在本地跑通 `npm start`；
3. 提交 PR，说明改动动机与影响范围。

分析规则（`lib/analyze.js`）的改动请在 PR 中附上「修改前 / 修改后」的对比结果，方便评估是否会引入误判。

## 许可证

本项目基于 [MIT License](LICENSE) 开源，可免费用于个人与商业项目，保留版权声明即可。
