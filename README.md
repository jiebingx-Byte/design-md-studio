# design.md Studio

**把任意网站，蒸馏成 AI 可读的设计规范。**

输入一个网址，自动抓取页面的 HTML 与外链 CSS，提取配色、字体、字阶、间距、圆角、断点与组件信号，输出一份带证据与置信度的 Markdown 设计文档 —— 直接喂给 AI，让它按这套风格写页面。

[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org)
[![Deploy](https://img.shields.io/badge/deploy-self--hosted%20%7C%20serverless-555.svg)](#部署)

[在线体验](https://design-md.traesite.cn) · [问题反馈](https://github.com/jiebingx-Byte/design-md-studio/issues)

![design.md Studio 界面截图](docs/screenshot.png)

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [功能特性](#功能特性)
- [快速开始](#快速开始)
- [部署](#部署)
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
| AI 叙述层 | 可选接入 OpenAI 兼容接口，把测量结果写成完整设计规范（Overview / 原则 / 组件说明 / Do & Don't） |
| 样板间 | 用被分析站点自己的令牌渲染真实组件（按钮/卡片/输入框/字阶），可直观对照 |
| Markdown | 标准 DESIGN.md：YAML 令牌（colors / typography / rounded / spacing / components）+ 11 个说明章节 |
| 结果操作 | 一键复制、下载 `.md` |

## 快速开始

需要 Node.js 20 或更高版本。

```bash
git clone https://github.com/jiebingx-Byte/design-md-studio.git
cd design-md-studio
npm start
```

打开 <http://localhost:8000>，输入任意公开网址即可。

> `npm start` 使用 `server.js`（Node HTTP 服务），同一个进程同时提供静态文件与接口，适合本地开发与自托管。

## 部署

生产环境由两部分组成：

| 部分 | 内容 | 要求 |
| --- | --- | --- |
| 静态前端 | `public/` 下的三个文件 | 任意静态文件托管 |
| 分析接口 | `POST /api/analyze` | 能运行 Node.js 20+ 或等价 JS 运行时 |

最直接的方式是用一个进程同时提供两者：

```bash
PORT=8080 npm start   # 不设置时默认 8000
```

服务监听 `0.0.0.0`，端口由 `PORT` 环境变量控制，静态资源与接口同源，不需要额外配置。

如果希望前后端分离，把 `public/` 托管到任意静态服务，把分析接口单独部署，然后在 `index.html` 中指定接口地址：

```html
<script>window.DESIGNMD_API_BASE = 'https://api.example.com'</script>
```

接口已开启 CORS，允许 `POST` 与 `OPTIONS` 预检。

> 仓库同时提供一个 `worker.js` 入口，供 Serverless 类运行时使用；它与 `server.js` 共用 `lib/analyze.js`，同一套逻辑，按需选用。

## AI 叙述层（可选）

令牌由规则测量，叙述由模型生成——模型只拿到测量结果，不允许改动任何色值或尺寸。

配置三个环境变量即可启用：

| 变量 | 说明 | 示例 |
| --- | --- | --- |
| `LLM_API_KEY` | 兼容接口的密钥，仅在服务端使用 | `sk-...` |
| `LLM_BASE_URL` | 接口根地址，留空则用 OpenAI 官方 | `https://api.deepseek.com/v1` |
| `LLM_MODEL` | 模型名，留空默认 `gpt-4o-mini` | `deepseek-chat` |

```bash
LLM_API_KEY=sk-xxx LLM_BASE_URL=https://api.deepseek.com/v1 LLM_MODEL=deepseek-chat npm start
```

行为约定：

- 未配置 key → 自动使用模板叙述，接口照常返回 200，`meta.ai.used = false`；
- 模型超时或报错 → 同样降级到模板，原因写入 `meta.ai.error`，不会让整个请求失败；
- 密钥只在服务端读取，永不下发浏览器；前端通过 `GET /api/capabilities` 判断是否显示 AI 开关；
- 单次生成通常增加 3–8 秒延迟，费用取决于所选模型。

## API 契约

### `POST /api/analyze`
请求：

```json
{ "url": "https://linear.app", "ai": true }
```

`ai` 可选，默认 `true`（服务端未配置密钥时会自动降级）。

成功响应（200）：

```json
{
  "ok": true,
  "data": {
    "markdown": "---\nversion: alpha\n...",
    "ruleMarkdown": "规则版文档，供对照",
    "spec": { "colors": {}, "typography": {}, "rounded": {}, "spacing": {}, "components": {} },
    "model": { "palette": {}, "fonts": [], "analysis": {}, "coverage": {} },
    "meta": {
      "url": "",
      "finalUrl": "",
      "title": "",
      "host": "",
      "cssFiles": 6,
      "htmlBytes": 0,
      "ai": { "requested": true, "used": true, "error": "" }
    }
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

`GET /api/capabilities` 返回 `{ "ok": true, "data": { "ai": true } }`，前端据此决定是否显示 AI 开关。

## 项目结构

```
.
├── server.js                  # Node 服务入口：本地预览与自托管部署
├── worker.js                  # 可选：Serverless 运行时入口（共用同一份分析逻辑）
├── lib/
│   ├── analyze.js             # 分析核心：抓取、解析、收敛、分析
│   ├── spec.js                # 令牌归一化 + DESIGN.md 渲染
│   └── llm.js                 # OpenAI 兼容接口的叙述层生成
├── public/                    # 静态前端
│   ├── index.html
│   ├── styles.css
│   └── app.js                 # 含轻量 Markdown 渲染器与样板间渲染
├── docs/
│   └── screenshot.png         # README 截图
├── wrangler.toml              # Serverless 入口的可选配置
├── wrangler.api.toml.example  # 仅提供接口的配置样例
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
  → 令牌归一化为 DESIGN.md 结构（colors / typography / rounded / spacing / components）
  → 可选：把令牌交给模型写叙述层，失败则用模板兜底
  → 输出 Markdown（YAML 令牌 + 11 个章节）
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

- **CPU 开销**：解析大体积 CSS 是本项目最大的成本。实测 50 KB CSS ≈ 5 ms、0.5 MB ≈ 34 ms、2 MB ≈ 59 ms（本地单线程，接近 CPU 计时口径）。若部署在按 CPU 时间计费的 Serverless 运行时，请先确认额度是否足够；自建 Node 服务不受此限制。
- **JS 渲染型站点**：服务端抓不到运行时注入的样式（CSS-in-JS、styled-components 等），此时覆盖率会降为 low 并在结果中说明。这是设计内的行为，不是 bug。
- **字体还原**：只读取字体栈，不下载字体文件。样板间里出现的是系统可用字体，属于近似渲染。
- **反爬站点**：Behance、Dribbble 等站点会直接拦截机房流量，返回连接超时或 403，无法分析。
- **限流非全局**：`429` 基于单实例内存计数，多实例部署时实际阈值会放宽；对精确限流有要求，请在网关或反向代理层配置。

## 常见问题

**Q：提示 `fetch failed` 或「连接目标站点超时」？**
目标站点在当前网络环境不可达，或被其安全策略拦截。换一个站点验证功能是否正常。

**Q：提示 `Unexpected end of JSON input`？**
响应体为空或被截断，通常是请求耗时超过网关限制。当前版本已加入空响应与解析失败的中文兜底提示。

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
