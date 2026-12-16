'use strict';

/**
 * Website -> design specification (markdown) extraction engine.
 * Runs entirely server-side with the Node.js 20 built-in fetch. No external deps.
 */

import { buildSpecTokens, renderSpecMarkdown, fallbackNarration } from './spec.js';
import { generateNarration, isConfigured } from './llm.js';

const MAX_HTML_BYTES = 3 * 1024 * 1024;
const MAX_CSS_FILES = 8;
const MAX_CSS_BYTES = 800 * 1024;
const FETCH_TIMEOUT_MS = 12000;
const CSS_TIMEOUT_MS = 6000;
// 整个分析请求的硬预算，必须明显小于反向代理的空闲超时
const TOTAL_BUDGET_MS = 38000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const NAMED_COLORS = {
  white: '#ffffff', black: '#000000', red: '#ff0000', blue: '#0000ff',
  green: '#008000', yellow: '#ffff00', orange: '#ffa500', purple: '#800080',
  pink: '#ffc0cb', brown: '#a52a2a', gray: '#808080', grey: '#808080',
  silver: '#c0c0c0', navy: '#000080', teal: '#008080', aqua: '#00ffff',
  cyan: '#00ffff', magenta: '#ff00ff', fuchsia: '#ff00ff', lime: '#00ff00',
  maroon: '#800000', olive: '#808000', gold: '#ffd700', indigo: '#4b0082',
  violet: '#ee82ee', crimson: '#dc143c', coral: '#ff7f50', salmon: '#fa8072',
  tan: '#d2b48c', beige: '#f5f5dc', ivory: '#fffff0', khaki: '#f0e68c',
  lavender: '#e6e6fa', orchid: '#da70d6', plum: '#dda0dd', turquoise: '#40e0d0',
  tomato: '#ff6347', wheat: '#f5deb3', whitesmoke: '#f5f5f5', gainsboro: '#dcdcdc',
  slategrey: '#708090', slategray: '#708090', darkgrey: '#a9a9a9', darkgray: '#a9a9a9',
  lightgrey: '#d3d3d3', lightgray: '#d3d3d3', dimgrey: '#696969', dimgray: '#696969'
};

const SKIP_VALUES = new Set([
  'transparent', 'currentcolor', 'inherit', 'initial', 'unset', 'revert', 'none', 'auto'
]);

/* ------------------------------------------------------------------ utils */

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16)
  };
}

function rgbToHex(r, g, b) {
  const to = (v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return '#' + to(r) + to(g) + to(b);
}

/** 按比例混合两个颜色，t 为第二个颜色的权重。 */
function mixHex(a, b, t) {
  const A = hexToRgb(a);
  const B = hexToRgb(b);
  return rgbToHex(A.r + (B.r - A.r) * t, A.g + (B.g - A.g) * t, A.b + (B.b - A.b) * t);
}

function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360;
  s = clamp(s, 0, 1);
  l = clamp(l, 0, 1);
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return { h, s, l };
}

function luminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  const f = (v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrast(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function saturation(hex) {
  const { r, g, b } = hexToRgb(hex);
  return rgbToHsl(r, g, b).s;
}

/** Parse one css color token into a normalized { hex, alpha } object. */
function parseColor(raw) {
  if (!raw) return null;
  const value = String(raw).trim().toLowerCase();
  if (!value || SKIP_VALUES.has(value)) return null;

  if (value[0] === '#') {
    const h = value.slice(1);
    if (h.length === 3 || h.length === 4) {
      const hex = '#' + h.slice(0, 3).split('').map((c) => c + c).join('');
      const alpha = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      return { hex, alpha };
    }
    if (h.length === 6 || h.length === 8) {
      if (!/^[0-9a-f]+$/.test(h)) return null;
      const hex = '#' + h.slice(0, 6);
      const alpha = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return { hex, alpha };
    }
    return null;
  }

  const rgbMatch = value.match(/^rgba?\(([^)]+)\)$/);
  if (rgbMatch) {
    const parts = rgbMatch[1].split(/[,\s/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const channel = (p) =>
      p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p);
    const r = channel(parts[0]);
    const g = channel(parts[1]);
    const b = channel(parts[2]);
    if ([r, g, b].some((n) => Number.isNaN(n))) return null;
    const alpha = parts[3] !== undefined ? parseFloat(parts[3]) : 1;
    return { hex: rgbToHex(r, g, b), alpha: Number.isNaN(alpha) ? 1 : alpha };
  }

  const hslMatch = value.match(/^hsla?\(([^)]+)\)$/);
  if (hslMatch) {
    const parts = hslMatch[1].split(/[,\s/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const h = parseFloat(parts[0]);
    const s = parseFloat(parts[1]) / 100;
    const l = parseFloat(parts[2]) / 100;
    if ([h, s, l].some((n) => Number.isNaN(n))) return null;
    const { r, g, b } = hslToRgb(h, s, l);
    const alpha = parts[3] !== undefined ? parseFloat(parts[3]) : 1;
    return { hex: rgbToHex(r, g, b), alpha: Number.isNaN(alpha) ? 1 : alpha };
  }

  if (NAMED_COLORS[value]) return { hex: NAMED_COLORS[value], alpha: 1 };
  return null;
}

const COLOR_TOKEN_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g;
const NAMED_RE = new RegExp('\\b(' + Object.keys(NAMED_COLORS).join('|') + ')\\b', 'g');

function extractColorsFromValue(value, allowNamed) {
  const out = [];
  const found = value.match(COLOR_TOKEN_RE) || [];
  for (const token of found) {
    const c = parseColor(token);
    if (c && c.alpha > 0.05) out.push(c);
  }
  if (allowNamed) {
    const named = value.toLowerCase().match(NAMED_RE) || [];
    for (const token of named) {
      const c = parseColor(token);
      if (c) out.push(c);
    }
  }
  return out;
}

function toPx(value) {
  const m = String(value).trim().match(/^(-?\d*\.?\d+)(px|rem|em|pt)?$/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (Number.isNaN(n)) return null;
  const unit = (m[2] || 'px').toLowerCase();
  if (unit === 'rem' || unit === 'em') return Math.round(n * 16 * 100) / 100;
  if (unit === 'pt') return Math.round(n * 1.3333 * 100) / 100;
  return n;
}

function sortNumeric(arr) {
  return Array.from(new Set(arr.filter((n) => Number.isFinite(n)))).sort((a, b) => a - b);
}

function safeDecode(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function truncate(str, len) {
  if (!str) return '';
  const s = String(str).replace(/\s+/g, ' ').trim();
  return s.length > len ? s.slice(0, len - 1) + '…' : s;
}

/* --------------------------------------------------------------- fetching */

function normalizeUrl(input) {
  if (!input || typeof input !== 'string') {
    throw new Error('请输入一个网站地址。');
  }
  let raw = input.trim();
  if (!raw) throw new Error('请输入一个网站地址。');
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('地址格式不正确，请输入完整的网址，例如 https://example.com');
  }
  if (!/^https?:$/.test(url.protocol)) {
    throw new Error('仅支持 http 或 https 地址。');
  }
  const host = url.hostname.toLowerCase();
  const blocked =
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '::1' ||
    host === '[::1]';
  if (blocked) {
    throw new Error('不支持访问内网或本地地址。');
  }
  return url;
}

function describeFetchError(err) {
  if (!err) return '无法访问目标站点。';
  if (err.name === 'AbortError') {
    return '目标站点响应超时，请稍后重试或换一个地址。';
  }
  const code = (err.cause && err.cause.code) || err.code || '';
  if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') {
    return '连接目标站点超时：该站点在当前网络环境下无法访问，或被网络策略拦截。';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return '域名解析失败，请检查网址是否拼写正确。';
  }
  if (code === 'ECONNREFUSED') {
    return '目标站点拒绝连接，可能已下线或只允许特定来源访问。';
  }
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') {
    return '与目标站点的连接被重置，可能被其反爬策略拦截。';
  }
  if (String(code).startsWith('CERT_') || String(code).startsWith('ERR_TLS')) {
    return '目标站点的 HTTPS 证书无法验证，已停止访问。';
  }
  if (err.message === 'fetch failed') {
    return '无法访问目标站点：网络不可达，或该站点拦截了自动化访问。';
  }
  return err.message || '无法访问目标站点。';
}

async function fetchText(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,text/css,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
        'Cache-Control': 'no-cache',
        'Upgrade-Insecure-Requests': '1'
      }
    });
    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? '该站点禁止了自动访问'
          : res.status === 429
            ? '请求被站点限流'
            : res.status === 404
              ? '页面不存在'
              : '无法获取页面';
      const err = new Error(`目标站点返回 HTTP ${res.status}（${hint}）。`);
      err.status = res.status;
      err.friendly = true;
      throw err;
    }
    const text = await res.text();
    return {
      text: text.slice(0, MAX_CSS_BYTES * 4),
      bytes: text.length,
      contentType: res.headers.get('content-type') || '',
      finalUrl: res.url || String(url)
    };
  } catch (err) {
    if (err && err.friendly) throw err;
    const wrapped = new Error(describeFetchError(err));
    wrapped.code = 'TARGET_UNREACHABLE';
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
}

/* ----------------------------------------------------------------- parsing */

function extractHtml(html) {
  const get = (re) => {
    const m = html.match(re);
    return m ? m[1] : '';
  };
  const title = safeDecode(get(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i)).trim();
  const description = get(
    /<meta[^>]+name=["']description["'][^>]*content=["']([^"']{0,500})["']/i
  ) || get(/<meta[^>]+content=["']([^"']{0,500})["'][^>]*name=["']description["']/i);
  const themeColor = get(/<meta[^>]+name=["']theme-color["'][^>]*content=["']([^"']+)["']/i);
  const lang = get(/<html[^>]+lang=["']([^"']+)["']/i);

  const inlineStyles = [];
  const styleRe = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let m;
  while ((m = styleRe.exec(html))) {
    inlineStyles.push(m[1].slice(0, 400 * 1024));
  }

  const cssLinks = [];
  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(html))) {
    const tag = m[0];
    if (!/rel\s*=\s*["']?[^"'>]*stylesheet/i.test(tag)) continue;
    const href = tag.match(/href\s*=\s*["']([^"']+)["']/i);
    if (!href) continue;
    const value = href[1].trim();
    if (!value || value.startsWith('data:')) continue;
    cssLinks.push(value);
  }

  const inlineStyleAttrs = [];
  const attrRe = /style\s*=\s*["']([^"']{1,2000})["']/gi;
  while ((m = attrRe.exec(html))) {
    inlineStyleAttrs.push(m[1]);
  }

  const count = (re) => (html.match(re) || []).length;

  return {
    title,
    description: safeDecode(description).trim(),
    themeColor,
    lang,
    inlineStyles,
    cssLinks,
    inlineStyleAttrs,
    structure: {
      sections: count(/<section\b/gi),
      buttons: count(/<button\b/gi) + count(/class\s*=\s*["'][^"']*\bbtn\b/gi),
      cards: count(/class\s*=\s*["'][^"']*\bcard\b/gi),
      nav: count(/<nav\b/gi),
      header: count(/<header\b/gi),
      footer: count(/<footer\b/gi),
      forms: count(/<form\b/gi),
      inputs: count(/<input\b/gi),
      images: count(/<img\b/gi),
      svgs: count(/<svg\b/gi),
      videos: count(/<video\b/gi),
      links: count(/<a\b/gi),
      h1: count(/<h1\b/gi),
      h2: count(/<h2\b/gi),
      h3: count(/<h3\b/gi)
    }
  };
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function analyzeCss(cssBlocks, inlineDecls) {
  const colors = new Map(); // hex -> { hex, count, roles: Map }
  const fonts = new Map();
  const fontSizes = [];
  const weights = new Map();
  const radii = [];
  const shadows = [];
  const spacings = [];
  const breakpoints = [];
  const maxWidths = [];
  const cssVars = new Map();
  const durations = [];
  const declarations = { flex: 0, grid: 0, total: 0 };
  const gridTemplates = [];
  const bodyBackgrounds = [];
  const fontFaces = [];
  const typeTuples = [];
  const componentRules = [];
  const COMPONENT_HINT = /(button|btn|card|nav|header|footer|input|field|select|table|chip|tag|badge|pill)/i;

  const roleFor = (prop) => {
    if (prop === 'color' || prop === 'caret-color' || prop === 'text-decoration-color') return 'text';
    if (prop.startsWith('background')) return 'surface';
    if (prop.startsWith('border') || prop === 'outline-color') return 'border';
    if (prop === 'box-shadow') return 'shadow';
    if (prop === 'fill' || prop === 'stroke') return 'icon';
    return 'other';
  };

  const addColor = (c, role, weight) => {
    if (!c || c.alpha < 0.06) return;
    const entry = colors.get(c.hex) || { hex: c.hex, count: 0, weight: 0, roles: new Map() };
    entry.count += 1;
    entry.weight += weight;
    entry.roles.set(role, (entry.roles.get(role) || 0) + 1);
    colors.set(c.hex, entry);
  };

  /** 把纯 var(--x) 引用还原成实际值，避免提示词里出现变量名。 */
  const resolveVar = (value, depth = 0) => {
    const raw = String(value || '').trim();
    if (depth > 4) return '';
    const m = raw.match(/^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/);
    if (!m) return raw;
    if (cssVars.has(m[1])) return resolveVar(cssVars.get(m[1]), depth + 1);
    return m[2] ? String(m[2]).trim() : '';
  };

  const processDecl = (prop, value, selector, weight) => {
    const p = prop.toLowerCase().trim();
    const v = resolveVar(value);
    if (!p || !v) return;
    declarations.total += 1;

    if (p === 'font-family') {
      const segments = v.split(',').map((s) => s.trim()).filter(Boolean);
      const concrete = segments.find(
        (s) => !/^var\(/i.test(s) && !SKIP_VALUES.has(s.replace(/["']/g, '').toLowerCase())
      );
      if (!concrete) return;
      const rawFirst = concrete.replace(/["']/g, '').trim();
      const key = rawFirst.toLowerCase();
      if (key && !SKIP_VALUES.has(key)) {
        const entry = fonts.get(key) || { name: rawFirst, stack: segments.join(', '), count: 0 };
        entry.count += 1;
        entry.stack = segments.join(', ');
        fonts.set(key, entry);
        entry.kind = /mono/.test(rawFirst.toLowerCase())
          ? 'mono'
          : /serif/.test(rawFirst.toLowerCase()) && !/sans-serif/.test(rawFirst.toLowerCase())
            ? 'serif'
            : 'sans';
      }
    } else if (p === 'font-size') {
      const px = toPx(v);
      if (px && px >= 8 && px <= 200) fontSizes.push(px);
    } else if (p === 'font-weight') {
      let w = v;
      if (/^var\(/i.test(w)) {
        const nm = w.toLowerCase();
        w = /semibold/.test(nm) ? '600' : /medium/.test(nm) ? '500' : /bold/.test(nm) ? '700' : /light/.test(nm) ? '300' : '';
      }
      if (w && !SKIP_VALUES.has(w.toLowerCase())) weights.set(w, (weights.get(w) || 0) + 1);
    } else if (p === 'border-radius' || p.endsWith('border-radius')) {
      const tokens = v.split(/[\s/]+/).slice(0, 4);
      for (const t of tokens) {
        const px = toPx(t);
        if (px !== null && px >= 0) radii.push(px);
      }
    } else if (p === 'box-shadow') {
      if (!SKIP_VALUES.has(v.toLowerCase())) shadows.push(v);
    } else if (/^(margin|padding|gap|row-gap|column-gap|grid-gap)/.test(p)) {
      for (const t of v.split(/[\s/]+/)) {
        const px = toPx(t);
        if (px !== null && px > 0 && px < 400) spacings.push(px);
      }
    } else if (p === 'max-width' || p === 'width') {
      const px = toPx(v);
      if (px !== null && px >= 640 && px <= 2400) maxWidths.push(px);
    } else if (p === 'display') {
      if (v === 'flex' || v === 'inline-flex') declarations.flex += 1;
      if (v === 'grid' || v === 'inline-grid') declarations.grid += 1;
    } else if (p === 'grid-template-columns' || p === 'grid-template-rows') {
      gridTemplates.push(v);
    } else if (p === 'transition' || p === 'transition-duration' || p === 'animation') {
      const matches = v.match(/(\d*\.?\d+)(ms|s)\b/g) || [];
      for (const d of matches) {
        const n = parseFloat(d);
        durations.push(d.endsWith('ms') ? n : n * 1000);
      }
    } else if (p === 'background' || p === 'background-color') {
      if (selector && /\b(body|html|:root)\b/.test(selector)) {
        const found = extractColorsFromValue(v, false);
        if (found.length) bodyBackgrounds.push(found[0].hex);
      }
    }

    if (/color|background|border|box-shadow|fill|stroke|outline/.test(p)) {
      for (const c of extractColorsFromValue(v, true)) addColor(c, roleFor(p), weight);
    }
  };

  /** 语义权重：根变量与 body 才是设计意图，工具类的大量重复不算。 */
  const selectorWeight = (selector) => {
    if (!selector) return 2;
    if (/:root/.test(selector)) return 5;
    if (/(^|,|\s)(html|body)(\s|,|$|:)/.test(selector)) return 4;
    if (/(button|\.btn\b|\.button\b|\bh[1-6]\b|\.card\b|input\b|textarea\b)/i.test(selector)) return 3;
    return 1;
  };

  let cssBytes = 0;
  let ruleCount = 0;

  // 先收集全部变量，保证 var() 引用可以跨样式表还原
  for (const raw of cssBlocks) {
    const css = stripCssComments(raw);
    const varRe = /--([\w-]+)\s*:\s*([^;{}]+)/g;
    let vm;
    while ((vm = varRe.exec(css))) {
      const name = '--' + vm[1];
      const value = vm[2].trim().slice(0, 120);
      if (value && !cssVars.has(name)) cssVars.set(name, value);
    }
  }

  for (const raw of cssBlocks) {
    const css = stripCssComments(raw);
    cssBytes += raw.length;

    let m;
    const varRe = /--([\w-]+)\s*:\s*([^;{}]+)/g;
    while ((m = varRe.exec(css))) {
      const name = '--' + m[1];
      const value = m[2].trim().slice(0, 120);
      if (value && !cssVars.has(name)) cssVars.set(name, value);
    }

    const mediaRe = /@media[^{]*\(\s*(?:min|max)-width\s*:\s*([\d.]+)px[^{]*\)/gi;
    while ((m = mediaRe.exec(css))) {
      const px = parseFloat(m[1]);
      if (px >= 320 && px <= 2000) breakpoints.push(px);
    }

    const faceRe = /@font-face\s*\{([^}]*)\}/gi;
    while ((m = faceRe.exec(css))) {
      const family = m[1].match(/font-family\s*:\s*([^;]+)/i);
      if (!family) continue;
      const name = family[1].split(',')[0].replace(/["']/g, '').trim();
      if (name) fontFaces.push(name);
    }

    const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
    while ((m = ruleRe.exec(css))) {
      const selector = m[1].trim();
      const body = m[2];
      const weight = selectorWeight(selector);
      ruleCount += 1;
      const declMap = {};
      const declRe = /([-\w]+)\s*:\s*([^;{}]+)/g;
      let d;
      while ((d = declRe.exec(body))) {
        const key = d[1].toLowerCase().trim();
        declMap[key] = d[2].trim();
        processDecl(d[1], d[2], selector, weight);
      }

      // 收集「字号 + 行高 + 字距 + 字重 + 字体」的组合，用于生成角色化字阶
      const sizeRaw = declMap['font-size'];
      if (sizeRaw && typeTuples.length < 4000) {
        const px = toPx(resolveVar(sizeRaw));
        if (px && px >= 9 && px <= 220) {
          typeTuples.push({
            size: px,
            weight: resolveVar(declMap['font-weight'] || ''),
            lineHeight: resolveVar(declMap['line-height'] || ''),
            letterSpacing: resolveVar(declMap['letter-spacing'] || ''),
            family: resolveVar(declMap['font-family'] || ''),
            score: weight
          });
        }
      }

      // 收集组件相关规则的完整声明块，供组件级令牌聚合
      if (COMPONENT_HINT.test(selector) && componentRules.length < 4000) {
        componentRules.push({ selector, decls: declMap, score: weight });
      }
    }
  }

  for (const decl of inlineDecls) {
    const declRe = /([-\w]+)\s*:\s*([^;]+)/g;
    let d;
    while ((d = declRe.exec(decl))) {
      processDecl(d[1], d[2], '', 2);
    }
  }

  return {
    colors,
    fonts,
    fontSizes,
    weights,
    radii,
    shadows,
    spacings,
    breakpoints,
    maxWidths,
    cssVars,
    durations,
    declarations,
    gridTemplates,
    bodyBackgrounds,
    fontFaces,
    typeTuples,
    componentRules,
    cssBytes,
    ruleCount
  };
}

/* ------------------------------------------------------------ design model */

function buildPalette(colorMap, bodyBackgrounds) {
  const list = Array.from(colorMap.values())
    .filter((c) => c.count > 0)
    .sort((a, b) => b.weight - a.weight || b.count - a.count)
    .slice(0, 24)
    .map((c) => {
      const roles = {};
      for (const [role, n] of c.roles) roles[role] = n;
      const top = Object.keys(roles).sort((x, y) => roles[y] - roles[x])[0] || 'other';
      return {
        hex: c.hex,
        count: c.count,
        weight: c.weight,
        roles,
        primaryRole: top,
        luminance: luminance(c.hex),
        saturation: saturation(c.hex)
      };
    });

  const canvasHex =
    bodyBackgrounds[0] ||
    (list.find((c) => c.primaryRole === 'surface') || {}).hex ||
    list[0]?.hex ||
    '#ffffff';
  const theme = luminance(canvasHex) > 0.42 ? 'light' : 'dark';

  const accentPool = list.filter((c) => c.saturation > 0.18 && contrast(c.hex, canvasHex) > 1.6);
  const strongAccents = accentPool.filter((c) => c.count >= 2);
  const accents = (strongAccents.length ? strongAccents : accentPool).sort(
    (a, b) => b.weight * (1 + b.saturation) - a.weight * (1 + a.saturation)
  );
  const accentHex = accents[0]?.hex || null;
  const accentAltHex = accents.find((c) => c.hex !== accentHex)?.hex || null;

  const canvasLum = luminance(canvasHex);
  const surfaces = list
    .filter(
      (c) =>
        c.roles.surface &&
        c.hex !== canvasHex &&
        c.hex !== accentHex &&
        c.hex !== accentAltHex &&
        c.saturation < 0.28 &&
        Math.abs(luminance(c.hex) - canvasLum) < 0.3
    )
    .sort((a, b) => b.weight - a.weight);
  const surfaceHex = surfaces[0]?.hex || canvasHex;

  const textColors = list
    .filter(
      (c) =>
        c.roles.text &&
        c.saturation < 0.4 &&
        c.hex !== accentHex &&
        c.hex !== accentAltHex
    )
    .sort((a, b) => b.weight - a.weight);
  const readableText = textColors.filter((c) => contrast(c.hex, canvasHex) >= 3.2);
  const textHex = readableText[0]?.hex || textColors[0]?.hex || (theme === 'light' ? '#111111' : '#f5f5f5');
  const mutedCandidates = textColors
    .filter((c) => c.hex !== textHex && contrast(c.hex, canvasHex) >= 2.4)
    .sort((a, b) => contrast(a.hex, canvasHex) - contrast(b.hex, canvasHex));
  const mutedHex = mutedCandidates[0]?.hex || mixHex(textHex, canvasHex, 0.34);

  const borders = list.filter((c) => c.roles.border).sort((a, b) => b.weight - a.weight);
  const borderHex = borders[0]?.hex || (theme === 'light' ? '#e5e7eb' : '#2a2a2a');

  return {
    list,
    canvasHex,
    surfaceHex,
    textHex,
    mutedHex,
    borderHex,
    accentHex,
    accentAltHex,
    theme
  };
}

function guessBaseUnit(spacings) {
  const values = sortNumeric(spacings).filter((n) => n <= 160);
  if (!values.length) return 8;
  const candidates = [4, 8, 6, 5, 10, 12];
  let best = 8;
  let bestScore = -1;
  for (const base of candidates) {
    let score = 0;
    for (const v of values) {
      if (Math.abs(v % base) < 0.01 || Math.abs((v % base) - base) < 0.01) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = base;
    }
  }
  return best;
}

function buildStyleTags(model) {
  const tags = [];
  const radii = model.radii;
  const maxRadius = radii.length ? radii[radii.length - 1] : 0;
  const minRadius = radii.length ? radii[0] : 0;

  if (maxRadius >= 24) tags.push('大圆角 / 柔和');
  else if (maxRadius >= 8) tags.push('中等圆角');
  else tags.push('锐利直角');

  if (minRadius === 0 && maxRadius === 0) tags.push('无圆角 / 硬边');

  if (model.shadows.length >= 3) tags.push('强层叠阴影');
  else if (model.shadows.length >= 1) tags.push('轻量投影');

  if (model.palette.theme === 'dark') tags.push('深色主题');
  else tags.push('浅色主题');

  if (model.palette.accentHex) {
    const { h } = rgbToHsl(...Object.values(hexToRgb(model.palette.accentHex)));
    if (h >= 200 && h < 260) tags.push('冷色调强调色');
    else if (h >= 260 && h < 330) tags.push('紫色系强调色');
    else if (h >= 330 || h < 40) tags.push('暖色调强调色');
    else tags.push('自然色强调色');
  }

  const fontNames = model.fonts.map((f) => f.name).join(' ');
  if (/serif|playfair|georgia|times/.test(fontNames) && !/sans-serif/.test(fontNames)) {
    tags.push('衬线字体 / 编辑感');
  }
  if (/mono|code|jetbrains|fira/.test(fontNames)) tags.push('等宽字体点缀');

  if (model.declarations.grid > model.declarations.flex) tags.push('网格布局');
  else if (model.declarations.flex > 10) tags.push('弹性布局');

  return Array.from(new Set(tags));
}

function topKey(map) {
  let best = '';
  let bestScore = 0;
  for (const [key, score] of map) {
    if (score > bestScore) {
      bestScore = score;
      best = key;
    }
  }
  return best;
}

/** 按字号归并出「字号 → 行高 / 字距 / 字重 / 字体」的实际组合。 */
function buildTypeSystem(typeTuples) {
  const bySize = new Map();
  for (const t of typeTuples) {
    const entry =
      bySize.get(t.size) ||
      { size: t.size, score: 0, lineHeight: new Map(), letterSpacing: new Map(), weights: new Map(), families: new Map() };
    entry.score += t.score;
    const bump = (map, value) => {
      if (!value || /^(normal|initial|inherit|none)$/i.test(value)) return;
      map.set(value, (map.get(value) || 0) + 1);
    };
    bump(entry.lineHeight, t.lineHeight);
    bump(entry.letterSpacing, t.letterSpacing);
    bump(entry.weights, t.weight);
    bump(entry.families, t.family);
    bySize.set(t.size, entry);
  }
  return Array.from(bySize.values())
    .sort((a, b) => b.size - a.size)
    .map((e) => ({
      size: e.size,
      score: e.score,
      lineHeight: topKey(e.lineHeight),
      letterSpacing: topKey(e.letterSpacing),
      weight: topKey(e.weights),
      family: topKey(e.families)
    }));
}

const COMPONENT_KINDS = [
  ['button-primary', /(^|[^a-z])(button|btn)([^a-z]|$)/i],
  ['card', /card/i],
  ['nav', /(nav|header|menu)/i],
  ['input', /(input|field|select|textarea)/i],
  ['table', /table/i],
  ['chip', /(chip|tag|badge|pill)/i],
  ['footer', /footer/i]
];

/** 从命中组件关键词的规则块里聚合出各组件的主样式。 */
function buildComponentStyles(rules) {
  const out = {};
  for (const [name, re] of COMPONENT_KINDS) {
    const hits = rules.filter((r) => re.test(r.selector));
    if (!hits.length) continue;
    const buckets = {
      background: new Map(),
      color: new Map(),
      radius: new Map(),
      padding: new Map(),
      border: new Map(),
      shadow: new Map(),
      fontSize: new Map()
    };
    const bump = (map, value, score) => {
      if (!value || /^(none|transparent|inherit|initial|unset|auto|0)$/i.test(value)) return;
      map.set(value, (map.get(value) || 0) + score);
    };
    for (const rule of hits) {
      const d = rule.decls;
      bump(buckets.background, d['background-color'] || d['background'], rule.score);
      bump(buckets.color, d['color'], rule.score);
      bump(buckets.radius, d['border-radius'], rule.score);
      bump(buckets.padding, d['padding'], rule.score);
      bump(buckets.border, d['border'], rule.score);
      bump(buckets.shadow, d['box-shadow'], rule.score);
      bump(buckets.fontSize, d['font-size'], rule.score);
    }
    out[name] = {
      count: hits.length,
      backgroundColor: topKey(buckets.background),
      textColor: topKey(buckets.color),
      radius: topKey(buckets.radius),
      padding: topKey(buckets.padding),
      border: topKey(buckets.border),
      shadow: topKey(buckets.shadow),
      fontSize: topKey(buckets.fontSize)
    };
  }
  return out;
}

function buildModel(url, html, parsed, css) {
  const palette = buildPalette(css.colors, css.bodyBackgrounds);

  const faceFonts = Array.from(new Set(css.fontFaces)).slice(0, 3).map((name) => ({
    name,
    stack: `${name}, sans-serif`,
    count: 0,
    kind: 'sans'
  }));

  const fonts = Array.from(css.fonts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)
    .map((f) => ({ name: f.name, stack: f.stack, count: f.count, kind: f.kind || 'sans' }));
  const fontList = fonts.length ? fonts : faceFonts;

  const sizes = Array.from(new Set(css.fontSizes)).sort((a, b) => a - b);
  const fontSizes = sizes.filter((s) => s <= 96).slice(0, 14);

  const weightList = Array.from(css.weights.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([value, count]) => ({ value, count }));

  const radii = sortNumeric(css.radii).filter((r) => r <= 999).slice(0, 10);
  const shadows = Array.from(new Set(css.shadows)).slice(0, 6);
  const spacings = sortNumeric(css.spacings).slice(0, 16);
  const breakpoints = sortNumeric(css.breakpoints).filter((b) => b >= 360).slice(0, 10);
  const maxWidths = sortNumeric(css.maxWidths).slice(-6).reverse();
  const durations = sortNumeric(css.durations).slice(0, 8);
  const cssVars = Array.from(css.cssVars.entries()).slice(0, 40).map(([name, value]) => ({ name, value }));

  const coverage = (() => {
    const rules = css.ruleCount || 0;
    const bytes = css.cssBytes || 0;
    let level = 'high';
    if (rules < 10 || bytes < 400) level = 'low';
    else if (rules < 40 || bytes < 10000) level = 'medium';
    return {
      cssBytes: bytes,
      rules,
      customProperties: css.cssVars.size,
      distinctColors: css.colors.size,
      hasMediaQueries: css.breakpoints.length > 0,
      level,
      note:
        level === 'low'
          ? '解析到的样式量很少，该站点可能主要在浏览器运行时注入样式，以下推断仅供参考。'
          : level === 'medium'
            ? '解析到中等数量的样式规则，部分维度可能不完整。'
            : '解析到充足的样式规则，各维度信号较完整。'
    };
  })();

  const model = {
    url,
    host: new URL(url).hostname.replace(/^www\./, ''),
    title: parsed.title || new URL(url).hostname,
    description: parsed.description,
    lang: parsed.lang,
    themeColor: parsed.themeColor,
    palette,
    fonts: fontList,
    fontSizes,
    weights: weightList,
    radii,
    shadows,
    spacings,
    breakpoints,
    maxWidths,
    durations,
    cssVars,
    structure: parsed.structure,
    declarations: css.declarations,
    coverage,
    typeSystem: buildTypeSystem(css.typeTuples || []),
    componentStyles: buildComponentStyles(css.componentRules || []),
    baseUnit: guessBaseUnit(css.spacings),
    extractedAt: new Date().toISOString().slice(0, 10)
  };
  model.styleTags = buildStyleTags(model);
  model.analysis = buildDesignAnalysis(model);
  model.prompt = model.analysis.promptText;
  return model;
}

/* --------------------------------------------------------- design analysis */

const KIND_LABEL = { sans: '无衬线', serif: '衬线', mono: '等宽' };

/**
 * 规则式设计分析：每条结论都绑定可测量的证据，并标注置信度。
 * 不做审美评判，无法测量的维度直接列入 unobserved。
 */
function buildDesignAnalysis(model) {
  const p = model.palette;
  const cov = model.coverage;
  const lowCov = cov.level === 'low';
  const conf = (level) => (lowCov ? 'low' : level);
  const dims = [];
  const unobserved = [];

  const sizes = model.fontSizes;
  const topColors = p.list.slice(0, 12);
  const neutral = topColors.filter((c) => c.saturation < 0.15).length;
  const saturated = topColors.filter((c) => c.saturation >= 0.18);

  const textContrast = contrast(p.textHex, p.canvasHex);

  dims.push({
    key: 'theme',
    label: '主题与底色',
    statement: `采用${p.theme === 'dark' ? '深色' : '浅色'}主题：页面底色 ${p.canvasHex}，${
      p.surfaceHex === p.canvasHex ? '卡片与浮层沿用底色、靠描边区分' : `卡片与浮层使用 ${p.surfaceHex}`
    }，正文 ${p.textHex}，辅助文字 ${p.mutedHex}。`,
    evidence: [
      `底色 ${p.canvasHex} 的相对亮度为 ${luminance(p.canvasHex).toFixed(2)}`,
      `正文与底色对比度 ${textContrast.toFixed(2)}:1`,
      ...(p.surfaceHex === p.canvasHex
        ? []
        : [`表面色与底色对比度 ${contrast(p.surfaceHex, p.canvasHex).toFixed(2)}:1`])
    ],
    confidence: conf('high')
  });

  dims.push({
    key: 'color',
    label: '配色策略',
    statement: topColors.length
      ? `高频色 ${topColors.length} 个，其中 ${neutral} 个为低饱和中性色；${
          p.accentHex
            ? saturated.length <= 2
              ? `以 ${p.accentHex} 作为单一强调色`
              : `以 ${p.accentHex} 为主强调色，另有 ${saturated.length - 1} 种高饱和色参与`
            : '未识别到明显的高饱和强调色，交互态可能依赖字重与描边'
        }。`
      : '未解析到可用于归纳的颜色值。',
    evidence: topColors.length
      ? [
          `中性色占比 ${Math.round((neutral / topColors.length) * 100)}%`,
          `权重最高的颜色 ${p.list[0].hex}（权重 ${p.list[0].weight}，出现 ${p.list[0].count} 次）`,
          `高饱和色数量 ${saturated.length}`,
          '强调色按权重与饱和度选出，可能混合语义色（成功 / 错误提示）'
        ]
      : [],
    confidence: conf(topColors.length >= 6 ? 'high' : 'medium')
  });

  if (model.fonts.length && sizes.length) {
    const main = model.fonts[0];
    const ratios = [];
    for (let i = 1; i < sizes.length; i += 1) ratios.push(sizes[i] / sizes[i - 1]);
    const medianRatio = ratios.length
      ? ratios.slice().sort((a, b) => a - b)[Math.floor(ratios.length / 2)]
      : null;
    dims.push({
      key: 'typography',
      label: '字体与字阶',
      statement: `主字体为 ${main.name}（${KIND_LABEL[main.kind] || '无衬线'}），共 ${model.fonts.length} 个字体族；字号覆盖 ${sizes[0]}–${sizes[sizes.length - 1]}px，共 ${sizes.length} 档${
        medianRatio ? `，相邻档位比例中位数约 ${medianRatio.toFixed(2)}` : ''
      }。`,
      evidence: model.fonts
        .slice(0, 3)
        .map((f) =>
          f.count > 0
            ? `${f.name}：出现 ${f.count} 次（${KIND_LABEL[f.kind] || '无衬线'}）`
            : `${f.name}：来自 @font-face 声明`
        )
        .concat(
          model.weights.length
            ? [`常用字重 ${model.weights.slice(0, 4).map((w) => w.value).join(' / ')}`]
            : []
        ),
      confidence: conf(sizes.length >= 4 ? 'high' : 'medium')
    });
  } else {
    unobserved.push('字体与字阶');
    dims.push({
      key: 'typography',
      label: '字体与字阶',
      statement: `未解析到可用的 ${model.fonts.length ? '字号' : 'font-family'} 声明（字体可能由运行时注入），请沿用系统默认字体栈。`,
      evidence: [],
      confidence: 'low'
    });
  }

  if (model.spacings.length >= 3) {
    dims.push({
      key: 'spacing',
      label: '间距节奏',
      statement: `间距取值集中在 ${model.spacings.slice(0, 6).join(' / ')}px，最小颗粒约 ${model.baseUnit}px。`,
      evidence: [
        `去重后的间距值 ${model.spacings.length} 个`,
        `最大间距 ${model.spacings[model.spacings.length - 1]}px`
      ],
      confidence: conf('high')
    });
  } else {
    unobserved.push('间距节奏');
  }

  if (model.radii.length) {
    const max = model.radii[model.radii.length - 1];
    const pill = model.radii.some((r) => r >= 99);
    dims.push({
      key: 'shape',
      label: '形态语言',
      statement: `圆角使用 ${model.radii.slice(0, 5).join(' / ')}px${pill ? '，并包含全圆角胶囊元素' : ''}，最大 ${max}px。`,
      evidence: [`去重后的圆角值 ${model.radii.length} 个`],
      confidence: conf('high')
    });
  } else {
    dims.push({
      key: 'shape',
      label: '形态语言',
      statement: '未解析到 border-radius 声明，界面以直角为主。',
      evidence: ['样式表中无圆角取值'],
      confidence: conf('medium')
    });
  }

  if (model.shadows.length) {
    dims.push({
      key: 'depth',
      label: '层级与投影',
      statement: `使用 ${model.shadows.length} 组不同的投影来区分层级，最深一档为 ${truncate(model.shadows[0], 60)}。`,
      evidence: model.shadows.slice(0, 2).map((s, i) => `投影 ${i + 1}：${truncate(s, 80)}`),
      confidence: conf('medium')
    });
  } else {
    dims.push({
      key: 'depth',
      label: '层级与投影',
      statement: '未解析到 box-shadow 声明，层级主要依赖底色差与描边表达。',
      evidence: ['样式表中无投影取值'],
      confidence: conf('medium')
    });
  }

  const layoutTotal = model.declarations.flex + model.declarations.grid;
  if (layoutTotal > 0) {
    dims.push({
      key: 'layout',
      label: '布局与断点',
      statement: `布局以 ${model.declarations.flex >= model.declarations.grid ? 'flex' : 'grid'} 为主（flex ${model.declarations.flex} 次 / grid ${model.declarations.grid} 次）；${
        model.breakpoints.length
          ? `定义 ${model.breakpoints.length} 个断点：${model.breakpoints.join(' / ')}px`
          : '未解析到媒体查询断点'
      }。`,
      evidence: model.maxWidths.length
        ? [`主要容器宽度 ${model.maxWidths.slice(0, 3).join(' / ')}px`]
        : [],
      confidence: conf(model.breakpoints.length ? 'high' : 'medium')
    });
  } else {
    unobserved.push('布局与断点');
  }

  const s = model.structure;
  if (s.buttons + s.cards + s.forms + s.inputs + s.nav > 0) {
    dims.push({
      key: 'components',
      label: '组件信号',
      statement: `页面中可识别的组件：按钮 ${s.buttons} 个、卡片 ${s.cards} 个、表单 ${s.forms} 个、输入控件 ${s.inputs} 个、导航 ${s.nav} 个。`,
      evidence: [
        `区块 ${s.sections} 个，图片与图标 ${s.images + s.svgs} 个`,
        `页面链接 ${s.links} 个`
      ],
      confidence: conf('medium')
    });
  } else {
    unobserved.push('组件信号');
  }

  if (model.durations.length) {
    dims.push({
      key: 'motion',
      label: '动效',
      statement: `交互过渡时长集中在 ${model.durations.slice(0, 4).map((d) => d + 'ms').join(' / ')}。`,
      evidence: [`解析到的过渡时长 ${model.durations.length} 种`],
      confidence: conf('medium')
    });
  } else {
    unobserved.push('动效');
    dims.push({
      key: 'motion',
      label: '动效',
      statement: '未解析到 transition / animation 时长声明。',
      evidence: [],
      confidence: 'low'
    });
  }

  const summaryParts = [
    `该站点为${p.theme === 'dark' ? '深色' : '浅色'}主题`,
    p.accentHex ? `以 ${p.accentHex} 为强调色，并搭配 ${neutral} 种中性色` : '未识别明显强调色',
    model.fonts[0] ? `主字体 ${model.fonts[0].name}` : '未解析到字体声明',
    sizes.length ? `字号 ${sizes.length} 档` : '',
    `间距基数约 ${model.baseUnit}px`,
    model.radii.length ? `圆角 ${model.radii.slice(0, 3).join('/')}px` : '以直角为主'
  ].filter(Boolean);
  const summary = summaryParts.join('，') + '。';

  const promptText = [
    `请按以下设计系统实现页面（来源 ${model.host}）：`,
    `- 颜色：底色 ${p.canvasHex}；表面 ${p.surfaceHex}；正文 ${p.textHex}；辅助 ${p.mutedHex}；描边 ${p.borderHex}${p.accentHex ? `；强调 ${p.accentHex}` : ''}`,
    `- 字体：${model.fonts[0] ? truncate(model.fonts[0].stack, 70) : '未解析到，请沿用系统无衬线字体'}；字号 ${sizes.slice(0, 8).join('/')}px${model.weights.length ? `；字重 ${model.weights.slice(0, 3).map((w) => w.value).join('/')}` : ''}`,
    `- 间距基数 ${model.baseUnit}px；常用 ${model.spacings.slice(0, 6).join('/')}px`,
    `- 圆角 ${model.radii.length ? model.radii.slice(0, 3).join('/') + 'px' : '0'}；${model.shadows.length ? '允许轻量投影' : '不使用投影'}`,
    `- 断点 ${model.breakpoints.length ? model.breakpoints.slice(0, 4).join('/') + 'px' : '640/768/1024/1280px'}`,
    `- 风格标签：${model.styleTags.join('、')}`,
    '- 不要引入以上清单之外的颜色与字号。'
  ].join('\n');

  return {
    summary: lowCov ? `${summary}（${cov.note}）` : summary,
    dimensions: dims,
    unobserved,
    promptText,
    confidence: cov.level
  };
}

/* ------------------------------------------------------------- markdown */

function cssVarNameFromRole(role, index) {
  const map = {
    canvas: 'color-canvas',
    surface: 'color-surface',
    text: 'color-text',
    muted: 'color-text-muted',
    border: 'color-border',
    accent: 'color-accent'
  };
  return map[role] || `color-${index}`;
}

function fontStackValue(font) {
  const stack = font.stack.replace(/\s+/g, ' ').trim();
  return stack.length > 90 ? `"${font.name}", sans-serif` : stack;
}

function buildMarkdown(model) {
  const p = model.palette;
  const L = [];
  const push = (line = '') => L.push(line);

  push('---');
  push(`name: design-${model.host.replace(/[^a-z0-9]+/gi, '-')}`);
  push(`description: Design system and UI rules extracted from ${model.url}, written for AI coding agents.`);
  push(`source: ${model.url}`);
  push(`extracted: ${model.extractedAt}`);
  push(`theme: ${p.theme}`);
  push(`summary: "${model.analysis.summary.replace(/"/g, "'")}"`);
  push(`confidence: ${model.coverage.level}`);
  push('---');
  push();
  push(`# ${truncate(model.title, 90)} — Design Spec`);
  push();
  push(`> 来源：${model.url}`);
  if (model.description) push(`> 站点描述：${truncate(model.description, 200)}`);
  push(`> 提取时间：${model.extractedAt}　|　主题基色：\`${p.canvasHex}\`（${p.theme === 'dark' ? '深色' : '浅色'}）`);
  push();

  /* 1. overview */
  push('## 1. Design at a glance');
  push();
  push('| 维度 | 结论 |');
  push('| --- | --- |');
  push(`| 主题 | ${p.theme === 'dark' ? 'Dark / 深色' : 'Light / 浅色'} |`);
  push(`| 画布色 | \`${p.canvasHex}\` |`);
  push(`| 强调色 | ${p.accentHex ? '`' + p.accentHex + '`' : '未识别到明显强调色'} |`);
  push(`| 主字体 | ${model.fonts[0] ? '`' + model.fonts[0].name + '`（' + model.fonts[0].kind + '）' : '系统默认'} |`);
  push(`| 圆角 | ${model.radii.length ? model.radii.slice(0, 4).map((r) => r + 'px').join(' / ') : '0（直角）'} |`);
  push(`| 间距基数 | ${model.baseUnit}px |`);
  push(`| 视觉风格 | ${model.styleTags.join('、')} |`);
  push();

  /* 2. design analysis */
  const analysis = model.analysis;
  const confLabel = { high: '高', medium: '中', low: '低' };
  push('## 2. Design analysis');
  push();
  push(`> ${analysis.summary}`);
  push();
  if (model.coverage.level !== 'high') {
    push(`> ⚠ ${model.coverage.note}`);
    push();
  }
  for (const dim of analysis.dimensions) {
    push(`### ${dim.label}（置信度：${confLabel[dim.confidence] || '低'}）`);
    push();
    push(dim.statement);
    if (dim.evidence.length) {
      push();
      for (const ev of dim.evidence) push(`- ${ev}`);
    }
    push();
  }
  if (analysis.unobserved.length) {
    push(`> 未观察到：${analysis.unobserved.join('、')}。这些维度未做推断，不要臆测。`);
    push();
  }

  /* 3. color */
  push('## 3. Color');
  push();
  push('### 3.1 Observed palette');
  push();
  push('| 色值 | 出现次数 | 主要用途 |');
  push('| --- | ---: | --- |');
  const roleLabel = { surface: '背景 / 面', text: '文字', border: '描边', shadow: '阴影', icon: '图标', other: '其他' };
  for (const c of p.list.slice(0, 12)) {
    push(`| \`${c.hex}\` | ${c.count} | ${roleLabel[c.primaryRole] || '其他'} |`);
  }
  push();
  push('### 3.2 Semantic roles');
  push();
  push('| 角色 | 色值 | 说明 |');
  push('| --- | --- | --- |');
  push(`| canvas / 页面底色 | \`${p.canvasHex}\` | 大面积铺底，占视觉主导 |`);
  push(`| surface / 卡片面 | \`${p.surfaceHex}\` | 卡片、浮层、次级容器 |`);
  push(`| text / 正文 | \`${p.textHex}\` | 主要文字颜色 |`);
  push(`| text-muted / 辅助文字 | \`${p.mutedHex}\` | 说明、注释、次要信息 |`);
  push(`| border / 分隔线 | \`${p.borderHex}\` | 描边、分割线、输入框边界 |`);
  if (p.accentHex) push(`| accent / 强调 | \`${p.accentHex}\` | 主按钮、链接、选中态 |`);
  if (p.accentAltHex) push(`| accent-alt / 次强调 | \`${p.accentAltHex}\` | 渐变、标签、装饰 |`);
  push();
  const contrastValue = contrast(p.textHex, p.canvasHex).toFixed(2);
  push(`正文与底色的对比度约为 **${contrastValue}:1**${Number(contrastValue) >= 4.5 ? '，满足 WCAG AA 正文要求。' : '，低于 WCAG AA 正文标准（4.5:1），浅色文字请仅用于大字号或装饰。'}`);
  push();

  push('### 3.3 Tokens');
  push();
  push('```css');
  push(':root {');
  push(`  --color-canvas: ${p.canvasHex};`);
  push(`  --color-surface: ${p.surfaceHex};`);
  push(`  --color-text: ${p.textHex};`);
  push(`  --color-text-muted: ${p.mutedHex};`);
  push(`  --color-border: ${p.borderHex};`);
  if (p.accentHex) push(`  --color-accent: ${p.accentHex};`);
  if (p.accentAltHex) push(`  --color-accent-alt: ${p.accentAltHex};`);
  p.list.slice(0, 8).forEach((c, i) => {
    const used = [p.canvasHex, p.surfaceHex, p.textHex, p.mutedHex, p.borderHex, p.accentHex, p.accentAltHex];
    if (used.includes(c.hex)) return;
    push(`  --color-extra-${i + 1}: ${c.hex};`);
  });
  push('}');
  push('```');
  push();

  push('### 3.4 Rules');
  push();
  push(`- 页面底色使用 \`${p.canvasHex}\`，不要引入第三种大面积背景色。`);
  push(p.accentHex
    ? `- 交互元素（按钮、链接、选中态）统一使用 \`${p.accentHex}\`，同一屏幕内强调色不超过 1 种。`
    : '- 站点未使用明显强调色，交互主要靠字重、下划线和描边区分，请沿用这种克制的处理。');
  push(`- 正文 \`${p.textHex}\`、辅助文字 \`${p.mutedHex}\` 两级足够，不要额外派生更多文字灰度。`);
  push(`- 分隔与描边使用 \`${p.borderHex}\`，优先 1px 实线而非粗描边。`);
  push();

  /* 3. typography */
  push('## 4. Typography');
  push();
  push('### 4.1 Families');
  push();
  if (model.fonts.length) {
    push('| 字体 | 类型 | 使用次数 | 字体栈 |');
    push('| --- | --- | ---: | --- |');
    for (const f of model.fonts) {
      push(`| ${f.name} | ${f.kind} | ${f.count} | \`${truncate(fontStackValue(f), 70)}\` |`);
    }
  } else {
    push('未显式声明字体，沿用浏览器默认字体栈。');
  }
  push();

  push('### 4.2 Scale');
  push();
  if (model.fontSizes.length) {
    push('| 字号 | 用途建议 |');
    push('| --- | --- |');
    const sizes = model.fontSizes;
    const label = (idx, total) => {
      if (idx === 0) return '最小字号：标签、脚注';
      if (idx === total - 1) return '最大字号：首屏标题 / 展示文字';
      if (idx < total * 0.35) return '辅助文字、说明';
      if (idx < total * 0.65) return '正文 / 列表';
      if (idx < total * 0.85) return '小标题 / 卡片标题';
      return '章节标题';
    };
    sizes.forEach((s, i) => {
      push(`| ${s}px / ${(s / 16).toFixed(3).replace(/0+$/, '').replace(/\.$/, '')}rem | ${label(i, sizes.length)} |`);
    });
  } else {
    push('未识别到显式字号，建议正文 16px、标题按 1.25 倍模块化递增。');
  }
  push();

  push('### 4.3 Weights & rhythm');
  push();
  if (model.weights.length) {
    push('常用字重：' + model.weights.map((w) => `\`${w.value}\``).join('、'));
  }
  const lineHeightNote = model.fontSizes.length
    ? `行高建议为字号的 1.5–1.7 倍；大标题可用 1.1–1.2。`
    : '正文行高建议 1.6。';
  push(lineHeightNote);
  push();

  push('### 4.4 Rules');
  push();
  push(`- 标题层级别超过 3 级，靠字号与字重拉开层级，而不是靠颜色。`);
  push(`- 正文最大行宽控制在 60–75 个字符，超出时增加左右留白。`);
  if (model.fonts.some((f) => f.kind === 'mono')) {
    push('- 等宽字体仅用于代码、数值、标签类微文案，不要用于正文段落。');
  }
  push();

  /* 4. layout */
  push('## 5. Space & layout');
  push();
  push('### 5.1 Spacing scale');
  push();
  if (model.spacings.length) {
    push('```');
    push(model.spacings.map((s) => `${s}px`).join(' · '));
    push('```');
    push(`识别出的间距基数约为 **${model.baseUnit}px**，请使用它的倍数（${[1, 2, 3, 4, 6, 8].map((n) => n * model.baseUnit + 'px').join(' / ')}）构建间距。`);
  } else {
    push(`未识别到显式间距，建议使用 ${model.baseUnit}px 栅格：8 / 16 / 24 / 32 / 48 / 64。`);
  }
  push();

  push('### 5.2 Layout');
  push();
  push(`- display:flex 使用 ${model.declarations.flex} 次，display:grid 使用 ${model.declarations.grid} 次。`);
  if (model.maxWidths.length) {
    push(`- 主要容器最大宽度：${model.maxWidths.slice(0, 3).map((w) => '`' + w + 'px`').join('、')}。`);
  }
  push(`- 页面结构信号：section ${model.structure.sections} 个、nav ${model.structure.nav} 个、header ${model.structure.header} 个、footer ${model.structure.footer} 个。`);
  push();

  push('### 5.3 Breakpoints');
  push();
  if (model.breakpoints.length) {
    push('| 断点 | 说明 |');
    push('| --- | --- |');
    model.breakpoints.forEach((b, i) => {
      const desc = i === 0 ? '小屏 / 移动端起点' : b >= 1200 ? '大屏 / 桌面宽屏' : '平板 / 桌面切换';
      push(`| ${b}px | ${desc} |`);
    });
  } else {
    push('未识别到媒体查询断点，建议采用 640 / 768 / 1024 / 1280px 四档。');
  }
  push();

  /* 5. shape */
  push('## 6. Shape, depth & motion');
  push();
  push('### 6.1 Radius');
  push();
  push(model.radii.length
    ? `常用圆角：${model.radii.slice(0, 6).map((r) => '`' + r + 'px`').join('、')}${model.radii.some((r) => r >= 999) ? '（含全圆角胶囊）' : ''}。`
    : '站点未使用圆角，保持全部直角以强化硬朗气质。');
  push();
  push('### 6.2 Elevation');
  push();
  if (model.shadows.length) {
    push('```css');
    model.shadows.slice(0, 4).forEach((s, i) => push(`--shadow-${i + 1}: ${truncate(s, 140)};`));
    push('```');
    push('阴影用于区分浮层与卡片的层级，不要在平铺内容上滥用。');
  } else {
    push('站点几乎不使用投影，层级靠底色差与 1px 描边表达。');
  }
  push();
  push('### 6.3 Motion');
  push();
  if (model.durations.length) {
    push(`过渡时长：${model.durations.slice(0, 5).map((d) => '`' + d + 'ms`').join('、')}。交互反馈保持短促，避免长动画。`);
  } else {
    push('未识别到显式过渡，建议 hover 使用 150–200ms ease-out。');
  }
  push();

  /* 6. components */
  push('## 7. Component patterns');
  push();
  push('| 组件 | 观察到的数量 | 落地建议 |');
  push('| --- | ---: | --- |');
  push(`| Button | ${model.structure.buttons} | 主按钮实底用强调色，次按钮描边或幽灵样式 |`);
  push(`| Card | ${model.structure.cards} | 表面色 + 1px 描边 + ${model.radii.length ? model.radii[Math.min(1, model.radii.length - 1)] + 'px' : '0'} 圆角 |`);
  push(`| Nav / Header | ${model.structure.nav + model.structure.header} | 顶部固定或粘性，高度保持克制的 56–72px |`);
  push(`| Form / Input | ${model.structure.forms + model.structure.inputs} | 边框色取 border token，聚焦时用强调色描边 |`);
  push(`| Image / Media | ${model.structure.images + model.structure.svgs} | 图片统一圆角与容器一致，避免混用不同圆角 |`);
  push(`| Section | ${model.structure.sections} | 区块之间用 64–120px 垂直留白拉开节奏 |`);
  push();

  /* 7. ai checklist */
  push('## 8. Implementation checklist (for AI agents)');
  push();
  push('1. 先建立 `:root` 令牌（见 3.3），所有颜色 / 圆角 / 间距都引用变量，禁止硬编码散落色值。');
  push(`2. 页面底色固定为 \`${p.canvasHex}\`，卡片面用 \`${p.surfaceHex}\`，文字只用 \`${p.textHex}\` 与 \`${p.mutedHex}\` 两级。`);
  push(`3. 标题字体使用 ${model.fonts[0] ? '`' + model.fonts[0].name + '`' : '系统无衬线字体'}，字号从 4.2 的阶梯中取值。`);
  push(`4. 所有间距取 ${model.baseUnit}px 的倍数，区块间距从 24px 起，主区块之间不小于 64px。`);
  push(`5. 圆角统一取 ${model.radii.length ? model.radii.slice(0, 3).map((r) => r + 'px').join(' / ') : '0px'}，不要在同一个页面混用直角与圆角。`);
  push('6. 交互态只用强调色 + 轻微透明度变化，不做多余的位移或缩放动画。');
  push('7. 完成后自查：颜色数量、字号层级、圆角数量是否与本文档一致。');
  push();

  /* 9. prompt */
  push('## 9. Ready-to-use prompt');
  push();
  push('以下段落可直接作为提示词使用，已省略表格与推导过程：');
  push();
  push('```text');
  push(analysis.promptText);
  push('```');
  push();

  /* 10. signals */
  push('## 10. Source signals');
  push();
  push('| 指标 | 数值 |');
  push('| --- | ---: |');
  push(`| 解析到的 CSS 声明 | ${model.declarations.total} |`);
  push(`| 解析到的 CSS 规则 | ${model.coverage.rules} |`);
  push(`| CSS 字节数 | ${model.coverage.cssBytes} |`);
  push(`| 分析置信度 | ${confLabel[model.coverage.level] || '低'} |`);
  push(`| 识别到的颜色 | ${p.list.length} |`);
  push(`| 字体族 | ${model.fonts.length} |`);
  push(`| 字号档位 | ${model.fontSizes.length} |`);
  push(`| CSS 变量 | ${model.cssVars.length} |`);
  push(`| 链接元素 | ${model.structure.links} |`);
  push();
  if (model.cssVars.length) {
    push('### 站点原始 CSS 变量（节选）');
    push();
    push('```css');
    model.cssVars.slice(0, 20).forEach((v) => push(`${v.name}: ${truncate(v.value, 80)};`));
    push('```');
    push();
  }
  push('---');
  push();
  push(`*Generated by design.md studio · ${model.extractedAt}*`);

  return L.join('\n');
}

/* ---------------------------------------------------------------- analyze */

function buildEvidence(tokens, model) {
  return {
    site: { host: tokens.host, theme: tokens.theme, tags: tokens.styleTags.slice(0, 8) },
    colors: tokens.colors,
    colorRoles: tokens.colorAssignment.slice(0, 18).map((c) => ({ token: c.token, role: c.role })),
    typography: tokens.typography,
    rounded: tokens.rounded,
    spacing: tokens.spacing,
    components: tokens.components,
    breakpoints: tokens.breakpoints,
    shadows: tokens.shadows.slice(0, 3),
    structure: model.structure,
    layout: {
      flex: model.declarations.flex,
      grid: model.declarations.grid,
      maxWidths: (model.maxWidths || []).slice(0, 3)
    },
    coverage: model.coverage
  };
}

async function analyzeSite(inputUrl, options = {}) {
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const remaining = () => deadline - Date.now();
  const budget = (fallback) => Math.max(1200, Math.min(fallback, remaining()));
  const assertBudget = () => {
    if (remaining() < 800) {
      throw new Error('分析超时：目标站点响应过慢，请稍后重试或换一个地址。');
    }
  };

  const url = normalizeUrl(inputUrl);
  const page = await fetchText(url.href, budget(FETCH_TIMEOUT_MS));
  const html = page.text;
  if (!html || html.length < 80) {
    throw new Error('目标站点返回内容为空，请确认地址是否正确。');
  }

  const parsed = extractHtml(html);

  const baseUrl = page.finalUrl || url.href;
  const cssBlocks = [...parsed.inlineStyles];

  const uniqueLinks = Array.from(new Set(
    parsed.cssLinks
      .map((href) => {
        try {
          return new URL(href, baseUrl).href;
        } catch {
          return null;
        }
      })
      .filter(Boolean)
  )).slice(0, MAX_CSS_FILES);

  assertBudget();
  const cssTimeout = budget(CSS_TIMEOUT_MS);
  const cssResults = await Promise.all(
    uniqueLinks.map(async (href) => {
      try {
        const res = await fetchText(href, cssTimeout);
        return res.text.slice(0, MAX_CSS_BYTES);
      } catch {
        return '';
      }
    })
  );
  for (const css of cssResults) {
    if (css) cssBlocks.push(css);
  }

  const css = analyzeCss(cssBlocks, parsed.inlineStyleAttrs);
  const model = buildModel(url.href, html, parsed, css);
  const ruleMarkdown = buildMarkdown(model);
  const tokens = buildSpecTokens(model);

  const aiRequested = options.ai !== false && isConfigured(options.llm);
  let narration = null;
  let aiError = '';
  if (aiRequested) {
    try {
      narration = await generateNarration(buildEvidence(tokens, model), options.llm);
    } catch (err) {
      aiError = (err && err.message) || '模型调用失败';
    }
  }
  const aiUsed = !!narration;
  if (!narration) narration = fallbackNarration(tokens, model);

  const markdown = renderSpecMarkdown(tokens, narration);

  return {
    markdown,
    ruleMarkdown,
    spec: tokens,
    model,
    meta: {
      url: url.href,
      finalUrl: baseUrl,
      title: model.title,
      host: model.host,
      theme: model.palette.theme,
      cssFiles: uniqueLinks.length,
      htmlBytes: page.bytes,
      ai: { requested: aiRequested, used: aiUsed, error: aiError }
    }
  };
}

export { analyzeSite, normalizeUrl };
