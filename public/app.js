'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

// 默认与静态站点同源；独立部署 API Worker 时在页面里设置 window.DESIGNMD_API_BASE
const API_ROOT = String(window.DESIGNMD_API_BASE || '').replace(/\/$/, '');
const ANALYZE_ENDPOINT = `${API_ROOT}/api/analyze`;
const CAPABILITIES_ENDPOINT = `${API_ROOT}/api/capabilities`;

const form = $('#analyze-form');
const input = $('#url-input');
const button = $('#analyze-btn');
const pipeline = $('#pipeline');
const alertBox = $('#alert');
const result = $('#result');
const aiWrap = $('#ai-toggle-wrap');
const aiToggle = $('#ai-toggle');
const aiHint = $('#ai-hint');

let aiAvailable = false;

async function loadCapabilities() {
  try {
    const res = await fetch(CAPABILITIES_ENDPOINT);
    const json = await res.json();
    aiAvailable = Boolean(json && json.ok && json.data && json.data.ai);
  } catch {
    aiAvailable = false;
  }
  if (aiAvailable) {
    aiWrap.hidden = false;
    aiHint.hidden = true;
  } else {
    aiWrap.hidden = true;
    aiHint.hidden = false;
  }
}

let currentMarkdown = '';
let currentModel = null;
let currentPrompt = '';
let currentSlug = 'design';
let timers = [];

/* ------------------------------------------------------------- markdown */

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function inline(text) {
  let out = escapeHtml(text);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  out = out.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return out;
}

function renderMarkdown(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) i = end + 1;
  }

  const html = [];
  let paragraph = [];
  let listType = null;
  let listItems = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      html.push(`<p>${inline(paragraph.join(' '))}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (listType && listItems.length) {
      html.push(`<${listType}>${listItems.map((it) => `<li>${inline(it)}</li>`).join('')}</${listType}>`);
    }
    listType = null;
    listItems = [];
  };
  const flushAll = () => {
    flushParagraph();
    flushList();
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      flushAll();
      i++;
      continue;
    }

    if (trimmed.startsWith('```')) {
      flushAll();
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        buf.push(lines[i]);
        i++;
      }
      i++;
      html.push(`<pre><code>${escapeHtml(buf.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushAll();
      const level = heading[1].length;
      html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i++;
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      flushAll();
      html.push('<hr />');
      i++;
      continue;
    }

    if (trimmed.startsWith('>')) {
      flushAll();
      const buf = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        buf.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      html.push(`<blockquote>${buf.map((l) => `<p>${inline(l)}</p>`).join('')}</blockquote>`);
      continue;
    }

    if (trimmed.includes('|') && lines[i + 1] && /^\s*\|?[\s:-]+\|[\s:|-]*$/.test(lines[i + 1])) {
      flushAll();
      const splitRow = (row) =>
        row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const header = splitRow(trimmed);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(splitRow(lines[i].trim()));
        i++;
      }
      html.push(
        '<table><thead><tr>' +
          header.map((c) => `<th>${inline(c)}</th>`).join('') +
          '</tr></thead><tbody>' +
          rows.map((r) => '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>').join('') +
          '</tbody></table>'
      );
      continue;
    }

    const ul = trimmed.match(/^[-*+]\s+(.*)$/);
    if (ul) {
      flushParagraph();
      if (listType && listType !== 'ul') flushList();
      listType = 'ul';
      listItems.push(ul[1]);
      i++;
      continue;
    }

    const ol = trimmed.match(/^\d+[.)]\s+(.*)$/);
    if (ol) {
      flushParagraph();
      if (listType && listType !== 'ol') flushList();
      listType = 'ol';
      listItems.push(ol[1]);
      i++;
      continue;
    }

    flushList();
    paragraph.push(trimmed);
    i++;
  }
  flushAll();

  return html.join('\n');
}

/* ------------------------------------------------------------------ tokens */

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function safeHex(value, fallback) {
  return HEX_RE.test(String(value || '')) ? String(value) : fallback;
}

function safeNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

// 只保留字体名与通用族名，去掉引号、分号、括号等可注入字符
function safeFont(value) {
  const cleaned = String(value || '')
    .replace(/[^a-zA-Z0-9\s,\-_.]/g, '')
    .slice(0, 120);
  return cleaned || 'system-ui, sans-serif';
}

function readableOn(hex) {
  if (!HEX_RE.test(hex)) return '#ffffff';
  const h = hex.slice(1);
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return lum > 0.6 ? '#111111' : '#ffffff';
}

/** 用被分析站点的 token 渲染的样板区，所有注入值都经过白名单清洗。 */
function renderSpecimen(model) {
  const p = model.palette;
  const canvas = safeHex(p.canvasHex, '#ffffff');
  const surface = safeHex(p.surfaceHex, canvas);
  const text = safeHex(p.textHex, '#111111');
  const muted = safeHex(p.mutedHex, text);
  const border = safeHex(p.borderHex, '#e5e7eb');
  const accent = safeHex(p.accentHex, text);
  const onAccent = readableOn(accent);

  const radiusList = model.radii && model.radii.length ? model.radii : [0];
  const radius = safeNum(radiusList[Math.min(1, radiusList.length - 1)], 8, 0, 28);
  const font = safeFont(model.fonts && model.fonts[0] ? model.fonts[0].stack : '');
  const sizes = (model.fontSizes || []).slice(0, 6);

  const style = [
    `--sp-canvas:${canvas}`,
    `--sp-surface:${surface}`,
    `--sp-text:${text}`,
    `--sp-muted:${muted}`,
    `--sp-border:${border}`,
    `--sp-accent:${accent}`,
    `--sp-on-accent:${onAccent}`,
    `--sp-radius:${radius}px`,
    `--sp-font:${font}`
  ].join(';');

  const scale = sizes.length
    ? sizes
        .map(
          (s) =>
            `<span class="sp-type" style="font-size:${Math.min(Number(s), 40)}px">Aa ${Number(s)}</span>`
        )
        .join('')
    : '<span class="sp-type" style="font-size:16px">Aa 16</span>';

  const spacingChips = (model.spacings || [])
    .slice(0, 6)
    .map((v) => `<span class="sp-chip">${Number(v)}px</span>`)
    .join('');
  const radiusChips = (model.radii || [])
    .slice(0, 5)
    .map((v) => `<span class="sp-chip" style="border-radius:${safeNum(v, 4, 0, 20)}px">圆角 ${Number(v)}</span>`)
    .join('');

  return `
    <div class="specimen" style="${style}">
      <div class="sp-head">
        <span class="sp-tag">SPECIMEN</span>
        <span class="sp-note">以下区块完全由该站点的设计令牌驱动渲染</span>
      </div>
      <div class="sp-body">
        <div class="sp-hero">
          <p class="sp-eyebrow">DESIGN SYSTEM</p>
          <h4 class="sp-h1">标题层级示例</h4>
          <h5 class="sp-h2">次级标题与卡片标题</h5>
          <p class="sp-p">正文示例：这段文字使用该站点的正文颜色与字体栈排布，用于观察行高与字号的实际观感。</p>
          <p class="sp-p sp-p--muted">辅助文字示例 Secondary text</p>
          <div class="sp-actions">
            <button type="button" class="sp-btn">主按钮</button>
            <button type="button" class="sp-btn sp-btn--ghost">次按钮</button>
            <a class="sp-link" href="#" onclick="return false">文字链接</a>
          </div>
        </div>
        <div class="sp-row">
          <div class="sp-card">
            <div class="sp-card-title">卡片标题</div>
            <p class="sp-p">卡片使用该站点的表面色、描边色与圆角。</p>
            <div class="sp-actions">
              <button type="button" class="sp-btn sp-btn--sm">操作</button>
            </div>
          </div>
          <div class="sp-card">
            <div class="sp-card-title">表单控件</div>
            <input class="sp-input" type="text" placeholder="输入框占位文字" />
            <p class="sp-p sp-p--muted">聚焦时使用强调色描边。</p>
          </div>
        </div>
        <div class="sp-scale">
          <div class="sp-label">字号阶梯</div>
          <div class="sp-scale-row">${scale}</div>
        </div>
        <div class="sp-rulers">
          <div class="sp-label">间距 / 圆角</div>
          <div class="sp-chips">${spacingChips}${radiusChips}</div>
        </div>
      </div>
    </div>`;
}

/* ---------------------------------------------------------------- analysis */

function renderAnalysis(model) {
  const a = model.analysis;
  if (!a) return '<p>暂无分析数据。</p>';
  const cov = model.coverage || {};
  const confLabel = { high: '高', medium: '中', low: '低' };

  const dims = a.dimensions
    .map(
      (d) => `
      <section class="dim">
        <header class="dim-head">
          <h4>${escapeHtml(d.label)}</h4>
          <span class="conf conf-${d.confidence}">置信度 ${confLabel[d.confidence] || '低'}</span>
        </header>
        <p class="dim-statement">${escapeHtml(d.statement)}</p>
        ${
          d.evidence.length
            ? `<ul class="dim-evidence">${d.evidence
                .map((e) => `<li>${escapeHtml(e)}</li>`)
                .join('')}</ul>`
            : ''
        }
      </section>`
    )
    .join('');

  return `
    <div class="analysis">
      <div class="analysis-summary">
        <p class="eyebrow-sm">DESIGN ANALYSIS</p>
        <p class="summary-text">${escapeHtml(a.summary)}</p>
        <div class="cov-row">
          <span class="chip">${cov.rules || 0} 条规则 · ${Math.round((cov.cssBytes || 0) / 1024)} KB CSS</span>
          <span class="chip accent">整体置信度 ${confLabel[cov.level] || '低'}</span>
        </div>
      </div>
      <div class="dims">${dims}</div>
      ${
        a.unobserved.length
          ? `<p class="unobserved">未观察到：${escapeHtml(a.unobserved.join('、'))}。这些维度未做推断。</p>`
          : ''
      }
      <div class="prompt-block">
        <div class="prompt-head">
          <span>可直接复用的提示词</span>
          <button type="button" class="ghost" id="copy-prompt">复制</button>
        </div>
        <pre class="prompt-text">${escapeHtml(a.promptText)}</pre>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ tokens */

function renderTokens(model) {
  if (!model) return '';
  const p = model.palette;
  const parts = [];

  const roleNames = {
    canvas: 'CANVAS',
    surface: 'SURFACE',
    text: 'TEXT',
    muted: 'TEXT MUTED',
    border: 'BORDER',
    accent: 'ACCENT'
  };
  const explicit = [
    ['canvas', p.canvasHex],
    ['surface', p.surfaceHex],
    ['text', p.textHex],
    ['muted', p.mutedHex],
    ['border', p.borderHex]
  ];
  if (p.accentHex) explicit.push(['accent', p.accentHex]);

  parts.push('<div class="token-block"><h3>Semantic colors</h3><div class="swatches">');
  for (const [role, hex] of explicit) {
    parts.push(
      `<div class="swatch"><div class="swatch-color" style="background:${hex}"></div>` +
      `<div class="swatch-info"><span class="swatch-name">${roleNames[role]}</span><span>${hex}</span></div></div>`
    );
  }
  parts.push('</div></div>');

  if (p.list && p.list.length) {
    parts.push('<div class="token-block"><h3>Observed palette</h3><div class="swatches">');
    for (const c of p.list.slice(0, 12)) {
      parts.push(
        `<div class="swatch"><div class="swatch-color" style="background:${c.hex}"></div>` +
        `<div class="swatch-info"><span>${c.hex}</span><span class="swatch-count">${c.count} 次</span></div></div>`
      );
    }
    parts.push('</div></div>');
  }

  if (model.fonts.length) {
    parts.push('<div class="token-block"><h3>Typography</h3><div class="token-rows">');
    for (const f of model.fonts) {
      parts.push(
        `<div class="token-row"><span>${escapeHtml(f.name)}</span>` +
        `<span class="mono">${escapeHtml(f.kind)} · ${f.count} 次</span></div>`
      );
    }
    parts.push('</div>');
    if (model.fontSizes.length) {
      parts.push('<div class="scale-preview">');
      for (const s of model.fontSizes.slice(0, 10)) {
        parts.push(`<span style="font-size:${Math.min(s, 48)}px;line-height:1.1">Aa ${s}</span>`);
      }
      parts.push('</div>');
    }
    parts.push('</div>');
  }

  parts.push('<div class="token-block"><h3>Spacing / Radius / Breakpoints</h3>');
  if (model.spacings.length) {
    parts.push('<div class="pills" style="margin-bottom:10px">' +
      model.spacings.slice(0, 12).map((s) => `<span class="pill">${s}px</span>`).join('') + '</div>');
  }
  if (model.radii.length) {
    parts.push('<div class="pills" style="margin-bottom:10px">' +
      model.radii.slice(0, 8).map((r) => `<span class="pill">r ${r}</span>`).join('') + '</div>');
  }
  if (model.breakpoints.length) {
    parts.push('<div class="pills">' +
      model.breakpoints.map((b) => `<span class="pill">@ ${b}px</span>`).join('') + '</div>');
  }
  parts.push('</div>');

  return parts.join('');
}

/* ------------------------------------------------------------------ flow */

function resetPipeline() {
  timers.forEach(clearTimeout);
  timers = [];
  $$('.step', pipeline).forEach((el) => el.classList.remove('running', 'done'));
}

function startPipeline() {
  resetPipeline();
  pipeline.hidden = false;
  const steps = $$('.step', pipeline);
  steps[0].classList.add('running');
  timers.push(setTimeout(() => {
    steps[0].classList.replace('running', 'done');
    steps[1].classList.add('running');
  }, 1100));
  timers.push(setTimeout(() => {
    steps[1].classList.replace('running', 'done');
    steps[2].classList.add('running');
  }, 2400));
}

function finishPipeline() {
  resetPipeline();
  $$('.step', pipeline).forEach((el) => el.classList.add('done'));
  timers.push(setTimeout(() => { pipeline.hidden = true; }, 900));
}

function showError(message) {
  alertBox.textContent = message;
  alertBox.hidden = false;
}

function hideError() {
  alertBox.hidden = true;
}

function setLoading(loading) {
  button.disabled = loading;
  button.classList.toggle('loading', loading);
  $('.btn-label', button).textContent = loading ? '分析中' : '分析并生成';
}

function setTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + name));
}

$$('.tab').forEach((tab) => {
  tab.addEventListener('click', () => setTab(tab.dataset.tab));
});

$$('#examples button').forEach((btn) => {
  btn.addEventListener('click', () => {
    input.value = btn.dataset.url;
    input.focus();
  });
});

async function analyze(url) {
  hideError();
  setLoading(true);
  result.hidden = true;
  startPipeline();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);

  try {
    let res;
    let raw;
    try {
      res = await fetch(ANALYZE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, ai: aiAvailable ? aiToggle.checked : false }),
        signal: controller.signal
      });
      raw = await res.text();
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('分析等待超过 60 秒，已自动取消。请稍后重试，或换一个体量更小的网站。');
      }
      throw new Error('网络请求失败，请检查网络后重试。');
    }

    if (!raw) {
      throw new Error('服务端返回了空响应（分析可能超时或连接被中断），请重试一次。');
    }

    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(
        res && res.status >= 500
          ? '服务端暂时不可用，请稍后重试。'
          : '服务端返回了无法解析的内容，请重试。'
      );
    }
    if (!json.ok) throw new Error(json.error || '分析失败，请稍后重试。');

    const { markdown, model, meta } = json.data;
    currentMarkdown = markdown;
    currentModel = model;
    currentPrompt = (model.analysis && model.analysis.promptText) || '';
    currentSlug = (meta.host || 'design').replace(/[^a-z0-9]+/gi, '-');

    $('#result-title').textContent = model.title || meta.host;
    const link = $('#result-url');
    link.textContent = meta.url;
    link.href = meta.url;

    const metaBox = $('#result-meta');
    const cov = model.coverage || { level: 'high', note: '' };
    const confLabel = { high: '高', medium: '中', low: '低' };
    const ai = meta.ai || { requested: false, used: false, error: '' };
    metaBox.innerHTML = [
      `<span class="chip accent">${model.palette.theme === 'dark' ? 'DARK' : 'LIGHT'}</span>`,
      `<span class="chip">${model.fonts.length} FONTS</span>`,
      `<span class="chip">${model.palette.list.length} COLORS</span>`,
      `<span class="chip">${meta.cssFiles} CSS FILES</span>`,
      `<span class="chip conf-${cov.level}">置信度 ${confLabel[cov.level] || '低'}</span>`,
      `<span class="chip ${ai.used ? 'accent' : ''}">${ai.used ? 'AI 生成' : '模板生成'}</span>`
    ].join('');

    const note = $('#coverage-note');
    const notes = [];
    if (cov.level !== 'high' && cov.note) notes.push(cov.note);
    if (ai.requested && !ai.used) notes.push(`AI 叙述生成失败（${ai.error}），已回退到模板叙述。`);
    if (notes.length) {
      note.textContent = notes.join(' ');
      note.hidden = false;
    } else {
      note.hidden = true;
    }

    $('#md-preview').innerHTML = renderMarkdown(markdown);
    $('#md-source').textContent = markdown;
    $('#analysis-body').innerHTML = renderAnalysis(model);
    $('#tokens-body').innerHTML = renderSpecimen(model) + renderTokens(model);

    finishPipeline();
    setTab('preview');
    result.hidden = false;
    result.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    resetPipeline();
    pipeline.hidden = true;
    showError(err.message || '分析失败，请稍后重试。');
  } finally {
    clearTimeout(timer);
    setLoading(false);
  }
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const url = input.value.trim();
  if (!url) {
    showError('请先输入一个网站地址。');
    input.focus();
    return;
  }
  analyze(url);
});

/* --------------------------------------------------------------- actions */

async function copyMarkdown() {
  if (!currentMarkdown) return;
  const btn = $('#copy-btn');
  try {
    await navigator.clipboard.writeText(currentMarkdown);
    btn.textContent = '已复制';
  } catch {
    const ta = document.createElement('textarea');
    ta.value = currentMarkdown;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    btn.textContent = '已复制';
  }
  setTimeout(() => { btn.textContent = '复制'; }, 1600);
}

function downloadMarkdown() {
  if (!currentMarkdown) return;
  const blob = new Blob([currentMarkdown], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${currentSlug}-design.md`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

$('#copy-btn').addEventListener('click', copyMarkdown);
$('#download-btn').addEventListener('click', downloadMarkdown);

loadCapabilities();

document.addEventListener('click', async (e) => {
  const target = e.target;
  if (!target || target.id !== 'copy-prompt' || !currentPrompt) return;
  try {
    await navigator.clipboard.writeText(currentPrompt);
    target.textContent = '已复制';
  } catch {
    const ta = document.createElement('textarea');
    ta.value = currentPrompt;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    target.textContent = '已复制';
  }
  setTimeout(() => { target.textContent = '复制'; }, 1600);
});
