/**
 * 把测量到的数据整理成 DESIGN.md 规格。
 *
 * 分工：
 * - 令牌（colors / typography / rounded / spacing / components）全部来自规则测量，数字不由模型生成；
 * - 叙述（Overview、原则、组件说明、Do/Don't）优先用模型输出，模型不可用时退回模板。
 */

const ROUNDED_KEYS = ['xs', 'sm', 'md', 'lg', 'xl', 'pill'];
const ROUNDED_TARGETS = [4, 8, 16, 22, 30, 40];
const SPACING_KEYS = ['xxs', 'xs', 'sm', 'md', 'lg', 'xl', 'xxl', 'section'];
const SPACING_TARGETS = [2, 6, 8, 12, 16, 24, 32, 80];

const TYPE_ROLES = [
  'hero-display',
  'product-display',
  'section-display',
  'section-heading',
  'card-heading',
  'feature-heading',
  'body-large',
  'body',
  'caption',
  'micro'
];

const HUE_FAMILIES = [
  [15, 'red'],
  [40, 'orange'],
  [65, 'amber'],
  [160, 'green'],
  [190, 'teal'],
  [250, 'blue'],
  [280, 'indigo'],
  [320, 'violet'],
  [345, 'pink']
];

/* ------------------------------------------------------------- 颜色工具 */

function rgbOf(hex) {
  const h = hex.replace('#', '');
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16)
  };
}

function hslOf(hex) {
  const { r, g, b } = rgbOf(hex);
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === R) h = ((G - B) / d + (G < B ? 6 : 0)) * 60;
    else if (max === G) h = ((B - R) / d + 2) * 60;
    else h = ((R - G) / d + 4) * 60;
  }
  return { h, s, l };
}

function hueFamily(hue) {
  for (const [limit, name] of HUE_FAMILIES) {
    if (hue <= limit) return name;
  }
  return 'red';
}

function colorTokenName(hex, role) {
  const { h, s, l } = hslOf(hex);
  const semantic = { canvas: 'canvas', text: 'ink', muted: 'muted', border: 'hairline' };
  if (semantic[role]) return semantic[role];
  if (s < 0.18) {
    if (l > 0.94) return 'canvas';
    if (l < 0.12) return 'primary';
    if (l > 0.86) return 'soft-stone';
    if (l < 0.3) return 'charcoal';
    return 'slate';
  }
  const family = hueFamily(h);
  if (l < 0.28) return `deep-${family}`;
  if (l > 0.86) return `pale-${family}`;
  return family;
}

function uniqueName(base, used) {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let i = 2;
  while (used.has(`${base}-${i}`)) i += 1;
  const name = `${base}-${i}`;
  used.add(name);
  return name;
}

/* --------------------------------------------------------------- 令牌构建 */

function nearest(value, keys, targets, tolerance) {
  let bestIndex = -1;
  let bestDiff = Infinity;
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i] === null) continue;
    const diff = Math.abs(value - targets[i]);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIndex = i;
    }
  }
  if (bestIndex < 0 || bestDiff > tolerance) return -1;
  return bestIndex;
}

function buildRounded(model) {
  const values = Array.from(new Set((model.radii || []).filter((v) => v > 0 && v < 999))).sort(
    (a, b) => a - b
  );
  const out = {};
  const pool = ROUNDED_KEYS.map(() => null);
  for (const value of values) {
    const index = nearest(value, pool, ROUNDED_TARGETS, Math.max(2, value * 0.6));
    if (index >= 0 && pool[index] === null) pool[index] = value;
  }
  if (!pool.some((v) => v !== null) && values.length) pool[0] = values[0];
  pool.forEach((value, i) => {
    if (value !== null) out[ROUNDED_KEYS[i]] = value;
  });
  if ((model.radii || []).some((v) => v >= 99)) out.full = 9999;
  return out;
}

function buildSpacing(model) {
  const values = Array.from(new Set((model.spacings || []).filter((v) => v > 0))).sort(
    (a, b) => a - b
  );
  const out = {};
  const pool = SPACING_KEYS.map(() => null);
  for (const value of values) {
    const index = nearest(value, pool, SPACING_TARGETS, Math.max(1, value * 0.25));
    if (index >= 0 && pool[index] === null) pool[index] = value;
  }
  if (!pool.some((v) => v !== null)) {
    values.slice(0, SPACING_KEYS.length).forEach((value, i) => {
      pool[i] = value;
    });
  }
  pool.forEach((value, i) => {
    if (value !== null) out[SPACING_KEYS[i]] = value;
  });
  // 大间距段位需要真实的数值支撑，否则会输出误导性的 section: 20px
  if (out.section !== undefined && out.section < 40) delete out.section;
  if (out.xxl !== undefined && out.xxl < 16) delete out.xxl;
  return out;
}

function normalizeLineHeight(raw, size) {
  if (!raw) return null;
  const value = String(raw).trim();
  const num = parseFloat(value);
  if (Number.isNaN(num)) return null;
  if (value.endsWith('px')) return Math.round((num / size) * 100) / 100;
  if (value.endsWith('%')) return Math.round((num / 100) * 100) / 100;
  return Math.round(num * 100) / 100;
}

function normalizeLetterSpacing(raw, size) {
  if (!raw) return null;
  const value = String(raw).trim();
  const num = parseFloat(value);
  if (Number.isNaN(num)) return null;
  if (value.endsWith('rem') || value.endsWith('em')) return Math.round(num * size * 100) / 100;
  if (value.endsWith('px')) return Math.round(num * 100) / 100;
  return null;
}

function roleForSize(size) {
  if (size >= 88) return 'hero-display';
  if (size >= 64) return 'product-display';
  if (size >= 44) return 'section-display';
  if (size >= 34) return 'section-heading';
  if (size >= 26) return 'card-heading';
  if (size >= 21) return 'feature-heading';
  if (size >= 18) return 'body-large';
  if (size >= 15) return 'body';
  if (size >= 13) return 'caption';
  return 'micro';
}

function firstFamilyName(raw, fallback) {
  if (!raw) return fallback;
  const segments = String(raw)
    .split(',')
    .map((s) => s.replace(/["']/g, '').trim())
    .filter((s) => s && !/^var\(/i.test(s));
  return segments[0] || fallback;
}

function buildTypography(model) {
  const fallbackFamily = model.fonts && model.fonts[0] ? model.fonts[0].name : 'system-ui';
  const tuples = model.typeSystem && model.typeSystem.length ? model.typeSystem : [];
  const out = {};
  const used = new Set();

  if (tuples.length) {
    for (const tuple of tuples) {
      const role = roleForSize(tuple.size);
      if (used.has(role)) continue;
      used.add(role);
      out[role] = {
        fontFamily: firstFamilyName(tuple.family, fallbackFamily),
        fontSize: tuple.size,
        fontWeight: tuple.weight ? Number(tuple.weight) || tuple.weight : 400,
        lineHeight: normalizeLineHeight(tuple.lineHeight, tuple.size),
        letterSpacing: normalizeLetterSpacing(tuple.letterSpacing, tuple.size)
      };
    }
  }

  if (!Object.keys(out).length && model.fontSizes && model.fontSizes.length) {
    for (const size of model.fontSizes) {
      const role = roleForSize(size);
      if (used.has(role)) continue;
      used.add(role);
      out[role] = {
        fontFamily: fallbackFamily,
        fontSize: size,
        fontWeight: 400,
        lineHeight: null,
        letterSpacing: null
      };
    }
  }

  // 用扁平字号补齐角色覆盖（例如字号来自 var() 无法解析时）
  for (const size of model.fontSizes || []) {
    const role = roleForSize(size);
    if (out[role]) continue;
    out[role] = {
      fontFamily: fallbackFamily,
      fontSize: size,
      fontWeight: 400,
      lineHeight: null,
      letterSpacing: null
    };
  }

  // 保证输出顺序稳定
  const ordered = {};
  for (const role of TYPE_ROLES) {
    if (out[role]) ordered[role] = out[role];
  }
  return ordered;
}

function buildComponents(model, colorByHex, roundedByValue) {
  const styles = model.componentStyles || {};
  const out = {};
  const refColor = (hex) => (hex && colorByHex[hex.toLowerCase()] ? `{colors.${colorByHex[hex.toLowerCase()]}}` : null);
  const refRadius = (raw) => {
    if (!raw) return null;
    const first = String(raw).split(/[\s/]+/)[0];
    const num = parseFloat(first);
    if (Number.isNaN(num)) return null;
    if (num >= 999) return '{rounded.full}';
    const key = roundedByValue[Math.round(num)];
    return key ? `{rounded.${key}}` : `${Math.round(num)}px`;
  };

  for (const [name, style] of Object.entries(styles)) {
    const entry = {};
    const clean = (value) => (value && !/var\(/i.test(value) ? value : '');
    const bg = clean(style.backgroundColor);
    if (bg) entry.backgroundColor = refColor(bg) || bg;
    const text = clean(style.textColor);
    if (text) entry.textColor = refColor(text) || text;
    if (name === 'button-primary') entry.typography = '{typography.button}';
    const radius = refRadius(clean(style.radius));
    if (radius) entry.rounded = radius;
    if (clean(style.padding)) entry.padding = clean(style.padding);
    if (clean(style.border)) entry.border = clean(style.border);
    if (clean(style.shadow)) entry.elevation = clean(style.shadow);
    if (Object.keys(entry).length) out[name] = entry;
  }
  return out;
}

function buildSpecTokens(model) {
  const palette = model.palette || { list: [] };
  const used = new Set(['button']);
  const colors = {};
  const colorByHex = {};
  const assignment = [];

  const push = (hex, baseName) => {
    if (!hex) return;
    const key = hex.toLowerCase();
    if (colorByHex[key]) return;
    const name = uniqueName(baseName, used);
    colors[name] = hex;
    colorByHex[key] = name;
  };

  push(palette.canvasHex, colorTokenName(palette.canvasHex, 'canvas'));
  push(palette.textHex, colorTokenName(palette.textHex, 'text'));
  push(palette.surfaceHex, colorTokenName(palette.surfaceHex, 'surface'));
  push(palette.mutedHex, colorTokenName(palette.mutedHex, 'muted'));
  push(palette.borderHex, colorTokenName(palette.borderHex, 'border'));
  if (palette.accentHex) push(palette.accentHex, colorTokenName(palette.accentHex, 'accent'));
  if (palette.accentAltHex) push(palette.accentAltHex, colorTokenName(palette.accentAltHex, 'accent'));

  for (const item of palette.list || []) {
    if (!item || !item.hex) continue;
    if (colors[colorByHex[item.hex.toLowerCase()]]) {
      assignment.push({ token: colorByHex[item.hex.toLowerCase()], hex: item.hex, role: item.primaryRole });
      continue;
    }
    const name = uniqueName(colorTokenName(item.hex, item.primaryRole), used);
    colors[name] = item.hex;
    colorByHex[item.hex.toLowerCase()] = name;
    assignment.push({ token: name, hex: item.hex, role: item.primaryRole });
  }

  const rounded = buildRounded(model);
  const roundedByValue = {};
  for (const [key, value] of Object.entries(rounded)) {
    roundedByValue[Math.round(value)] = key;
  }

  return {
    version: 'alpha',
    name: `design-${model.host.replace(/[^a-z0-9]+/gi, '-')}`,
    source: model.url,
    host: model.host,
    title: model.title,
    theme: palette.theme,
    colors,
    colorAssignment: assignment,
    typography: buildTypography(model),
    rounded,
    spacing: buildSpacing(model),
    components: buildComponents(model, colorByHex, roundedByValue),
    breakpoints: model.breakpoints || [],
    shadows: model.shadows || [],
    coverage: model.coverage,
    styleTags: model.styleTags || []
  };
}

/* --------------------------------------------------------------- YAML 输出 */

function yamlValue(value) {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  const text = String(value);
  if (/[:#{}\[\],&*?|<>=!%@`"']/.test(text) || text === '') {
    return `"${text.replace(/"/g, '\\"')}"`;
  }
  return text;
}

function yamlBlock(obj, indent) {
  const pad = ' '.repeat(indent);
  const lines = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'object' && !Array.isArray(value)) {
      lines.push(`${pad}${key}:`);
      lines.push(yamlBlock(value, indent + 2));
    } else if (Array.isArray(value)) {
      lines.push(`${pad}${key}:`);
      for (const item of value) lines.push(`${pad}  - ${yamlValue(item)}`);
    } else {
      lines.push(`${pad}${key}: ${yamlValue(value)}`);
    }
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------- 渲染正文 */

function renderColorGroup(title, items, narrationText) {
  if (!items.length) return [];
  const lines = [`### ${title}`, ''];
  for (const item of items) {
    lines.push(`- **${item.token}** (\`${item.hex}\`)${item.note ? `: ${item.note}` : ''}`);
  }
  if (narrationText) lines.push('', narrationText);
  lines.push('');
  return lines;
}

function renderSpecMarkdown(tokens, narration) {
  const n = narration || {};
  const yaml = [
    '---',
    yamlBlock(
      {
        version: tokens.version,
        name: tokens.name,
        description: n.description || `${tokens.host} design system extracted from ${tokens.source}.`,
        colors: tokens.colors,
        typography: tokens.typography,
        rounded: tokens.rounded,
        spacing: tokens.spacing,
        components: tokens.components
      },
      0
    ),
    '---',
    ''
  ].join('\n');

  const lines = [];
  const push = (line = '') => lines.push(line);

  push(`## Overview`);
  push();
  push(n.overview || '');
  push();
  if (Array.isArray(n.keyCharacteristics) && n.keyCharacteristics.length) {
    push('**Key Characteristics:**');
    for (const item of n.keyCharacteristics) push(`- ${item}`);
    push();
  }

  push('## Colors');
  push();
  const groups = n.colorGroups || {};
  lines.push(...renderColorGroup('Brand & Accent', groups.brand || [], groups.brandNote));
  lines.push(...renderColorGroup('Surface & Background', groups.surface || [], groups.surfaceNote));
  lines.push(...renderColorGroup('Text & Rules', groups.text || [], groups.textNote));
  lines.push(...renderColorGroup('Semantic & Utility', groups.semantic || [], groups.semanticNote));
  if (n.gradientNote) {
    push('### Gradient System');
    push();
    push(n.gradientNote);
    push();
  }

  push('## Typography');
  push();
  push('### Font Family');
  push();
  for (const family of n.fontFamilies || []) {
    push(`- **${family.role}**: \`${family.family}\`${family.fallback ? `, falling back to ${family.fallback}` : ''}.`);
  }
  push();
  push('### Hierarchy');
  push();
  push('| Role | Font | Size | Weight | Line Height | Letter Spacing | Notes |');
  push('|---|---|---:|---:|---:|---:|---|');
  for (const [role, t] of Object.entries(tokens.typography)) {
    const note = (n.typographyNotes && n.typographyNotes[role]) || '';
    push(
      `| ${role} | ${t.fontFamily} | ${t.fontSize}px | ${t.fontWeight} | ${t.lineHeight ?? '—'} | ${
        t.letterSpacing === null || t.letterSpacing === undefined ? '—' : `${t.letterSpacing}px`
      } | ${note} |`
    );
  }
  push();
  if (Array.isArray(n.typographyPrinciples) && n.typographyPrinciples.length) {
    push('### Principles');
    push();
    for (const item of n.typographyPrinciples) push(`- ${item}`);
    push();
  }

  push('## Layout');
  push();
  push('### Spacing System');
  push();
  push(
    n.spacingNote ||
      `The measured spacing values map to a ${Object.values(tokens.spacing)[0] || ''}px-based scale: ${Object.entries(
        tokens.spacing
      )
        .map(([k, v]) => `${k} ${v}px`)
        .join(', ')}.`
  );
  push();
  push('### Grid & Container');
  push();
  for (const item of n.grid || []) push(`- ${item}`);
  push();
  if (n.whitespace) {
    push('### Whitespace Philosophy');
    push();
    push(n.whitespace);
    push();
  }

  push('## Elevation & Depth');
  push();
  push(n.elevationNote || 'Depth is expressed through surface alternation, borders and media contrast.');
  push();
  if (Array.isArray(n.elevation) && n.elevation.length) {
    push('| Level | Treatment | Use |');
    push('|---|---|---|');
    for (const row of n.elevation) push(`| ${row.level} | ${row.treatment} | ${row.use} |`);
    push();
  }

  push('## Shapes');
  push();
  push('### Radius Scale');
  push();
  push('| Token | Value | Role |');
  push('|---|---:|---|');
  for (const [key, value] of Object.entries(tokens.rounded)) {
    const role = (n.radiusNotes && n.radiusNotes[key]) || '';
    push(`| \`${key}\` | ${value === 9999 ? '9999px' : `${value}px`} | ${role} |`);
  }
  push();
  if (n.imageTreatment) {
    push('### Image Treatment');
    push();
    push(n.imageTreatment);
    push();
  }

  push('## Components');
  push();
  for (const [name, style] of Object.entries(tokens.components)) {
    push(`### **\`${name}\`**`);
    push();
    const props = [];
    if (style.backgroundColor) props.push(`background ${style.backgroundColor}`);
    if (style.textColor) props.push(`text ${style.textColor}`);
    if (style.rounded) props.push(`radius ${style.rounded}`);
    if (style.padding) props.push(`padding ${style.padding}`);
    if (style.border) props.push(`border ${style.border}`);
    push(`Measured: ${props.join(', ') || 'no distinct declarations found'}.`);
    if (n.components && n.components[name]) push('', n.components[name]);
    push();
  }

  if (Array.isArray(n.dos) || Array.isArray(n.donts)) {
    push("## Do's and Don'ts");
    push();
    if (n.dos && n.dos.length) {
      push('### Do');
      push();
      for (const item of n.dos) push(`- ${item}`);
      push();
    }
    if (n.donts && n.donts.length) {
      push("### Don't");
      push();
      for (const item of n.donts) push(`- ${item}`);
      push();
    }
  }

  push('## Responsive Behavior');
  push();
  push('### Breakpoints');
  push();
  if (Array.isArray(n.responsive) && n.responsive.length) {
    push('| Name | Width | Key Changes |');
    push('|---|---:|---|');
    for (const row of n.responsive) push(`| ${row.name} | ${row.range} | ${row.changes} |`);
    push();
  } else {
    push(
      tokens.breakpoints.length
        ? `Measured breakpoints: ${tokens.breakpoints.map((b) => `${b}px`).join(', ')}.`
        : 'No explicit media query breakpoints were found in the parsed stylesheets.'
    );
    push();
  }
  if (n.touchTargets) {
    push('### Touch Targets');
    push();
    push(n.touchTargets);
    push();
  }
  if (Array.isArray(n.collapsing) && n.collapsing.length) {
    push('### Collapsing Strategy');
    push();
    for (const item of n.collapsing) push(`- ${item}`);
    push();
  }

  if (Array.isArray(n.iterationGuide) && n.iterationGuide.length) {
    push('## Iteration Guide');
    push();
    n.iterationGuide.forEach((item, i) => push(`${i + 1}. ${item}`));
    push();
  }

  if (Array.isArray(n.knownGaps) && n.knownGaps.length) {
    push('## Known Gaps');
    push();
    for (const item of n.knownGaps) push(`- ${item}`);
    push();
  }

  push('---');
  push();
  push(`*Generated by design.md studio · ${new Date().toISOString().slice(0, 10)}*`);

  return yaml + lines.join('\n');
}

/* ----------------------------------------------------------- 模板化降级 */

function fallbackNarration(tokens, model) {
  const theme = tokens.theme === 'dark' ? 'dark' : 'light';
  const accent = tokens.colors[Object.keys(tokens.colors).find((k) => /^(coral|blue|green|red|orange|amber|teal|indigo|violet|pink|deep-|pale-)/.test(k)) || ''] || '';
  const families = Array.from(new Set(Object.values(tokens.typography).map((t) => t.fontFamily)));
  const sizes = Object.values(tokens.typography).map((t) => t.fontSize);
  const minSize = sizes.length ? Math.min(...sizes) : 0;
  const maxSize = sizes.length ? Math.max(...sizes) : 0;
  const radiusValues = Object.values(tokens.rounded);
  const minRadius = radiusValues.length ? Math.min(...radiusValues) : 0;
  const maxRadius = radiusValues.length ? Math.max(...radiusValues) : 0;

  return {
    description: `${tokens.host} uses a ${theme} interface built on ${tokens.colors.canvas || 'a neutral canvas'}${
      accent ? ` with ${accent} as the strongest accent` : ''
    } and ${families.join(' / ') || 'a single type family'}.`,
    overview: `${tokens.host} is a ${theme} interface. The measured styles use ${
      Object.keys(tokens.colors).length
    } distinct colors, ${sizes.length} type sizes from ${minSize}px to ${maxSize}px, and radii from ${minRadius}px upward. Depth is expressed through ${
      tokens.shadows.length ? 'a small number of shadows' : 'borders and surface contrast'
    } rather than heavy elevation.`,
    keyCharacteristics: [
      `${theme === 'dark' ? 'Dark' : 'Light'} canvas with ${Object.keys(tokens.colors).length} distinct color tokens.`,
      `${sizes.length} typographic sizes, largest ${maxSize}px.`,
      radiusValues.length
        ? `Rounded corners from ${minRadius}px to ${maxRadius}px.`
        : 'Square corners throughout.',
      tokens.breakpoints.length
        ? `${tokens.breakpoints.length} responsive breakpoints.`
        : 'No explicit media query breakpoints detected.',
      `${Object.keys(tokens.components).length} component patterns identified from CSS rules.`
    ],
    colorGroups: (() => {
      const entries = tokens.colorAssignment;
      const isSurface = (t) => /^(canvas|soft-|pale-|surface)/.test(t);
      const isText = (t) => /^(ink|muted|slate|charcoal)/.test(t);
      const isLine = (t) => /^(hairline|border|full)/.test(t);
      const group = (predicate) =>
        entries.filter((c) => predicate(c.token)).slice(0, 6).map((c) => ({ token: c.token, hex: c.hex }));
      return {
        brand: group((t) => !isSurface(t) && !isText(t) && !isLine(t)),
        surface: group(isSurface),
        text: group(isText),
        semantic: group(isLine)
      };
    })(),
    fontFamilies: families.map((family, i) => ({ role: i === 0 ? 'Primary' : `Alternate ${i}`, family })),
    typographyPrinciples: [
      'Keep the number of distinct sizes small; scale hierarchy with size and weight rather than color.',
      `Body text sits at ${
        tokens.typography.body ? tokens.typography.body.fontSize : 16
      }px; do not introduce sizes outside the measured scale.`,
      'Use one family for UI text and reserve any monospaced or display family for labels only.'
    ],
    spacingNote: `Measured spacing scale: ${Object.entries(tokens.spacing)
      .map(([k, v]) => `${k} ${v}px`)
      .join(', ')}.`,
    grid: [
      `${model.declarations ? model.declarations.flex : 0} flex and ${
        model.declarations ? model.declarations.grid : 0
      } grid declarations were observed.`,
      model.maxWidths && model.maxWidths.length
        ? `Primary container widths: ${model.maxWidths.slice(0, 3).map((w) => `${w}px`).join(', ')}.`
        : 'No dominant container width was measured.'
    ],
    whitespace: 'Section spacing is the main rhythm tool; keep vertical gaps consistent with the spacing scale.',
    elevation: tokens.shadows.length
      ? [{ level: 'Raised', treatment: tokens.shadows[0].slice(0, 60), use: 'Cards, popovers, floating controls' }]
      : [{ level: 'Flat', treatment: 'No shadows', use: 'Default surfaces' }],
    radiusNotes: Object.fromEntries(
      Object.keys(tokens.rounded).map((key) => [key, key === 'full' ? 'Fully rounded controls' : 'Measured radius'])
    ),
    imageTreatment: 'Media uses the same radii as cards; avoid mixing square and rounded media on one screen.',
    components: Object.fromEntries(
      Object.keys(tokens.components).map((name) => [name, `Observed ${name} declarations aggregated from CSS rules.`])
    ),
    dos: [
      `Use ${tokens.colors.canvas || 'the measured canvas'} as the page background.`,
      'Stay within the measured type scale and spacing scale.',
      'Reuse the measured component radii instead of inventing new ones.'
    ],
    donts: [
      'Do not introduce colors outside the token list.',
      'Do not mix unrelated corner radii on the same surface.',
      'Do not add shadows where the source uses borders.'
    ],
    responsive: tokens.breakpoints.length
      ? tokens.breakpoints.map((b, i) => ({
          name: i === 0 ? 'Small' : `Breakpoint ${b}`,
          range: `${b}px`,
          changes: 'Layout reflow at this width'
        }))
      : [],
    touchTargets: 'Interactive controls inherit their padding from the measured component styles.',
    collapsing: [
      'Navigation collapses to a compact menu on narrow screens.',
      'Multi-column card grids stack into a single column.'
    ],
    iterationGuide: [
      'Start from the measured canvas color and the body text token.',
      'Apply the typography roles in descending order; never skip a level.',
      'Compose sections using the measured spacing scale.',
      'Reuse component tokens verbatim instead of restyling from scratch.'
    ],
    knownGaps: [
      'Fonts are referenced by family name only; no font files are bundled.',
      'Styles injected at runtime by client-side JavaScript cannot be observed from static CSS.',
      tokens.coverage && tokens.coverage.level !== 'high'
        ? 'Parsed stylesheet coverage was limited, so some tokens may be incomplete.'
        : 'Component usage is inferred from selector names, not from rendered DOM.'
    ]
  };
}

export { buildSpecTokens, renderSpecMarkdown, fallbackNarration };
