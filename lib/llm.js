/**
 * OpenAI 兼容接口的叙述层生成。
 * 只负责「文字」，所有色值 / 字号 / 圆角都由规则测量提供，模型不得改动。
 */

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_TIMEOUT_MS = 45000;

const SYSTEM_PROMPT = `You are a senior design-systems analyst.
You receive MEASURED facts extracted from a website's CSS. Write the narrative layer of a design specification.

Hard rules:
1. Never invent colors, font sizes, radii or spacing. Use only values present in the input.
2. Refer to colors by their token name (for example "deep-green") and include the hex only when it helps.
3. Be concrete and opinionated but never speculative about things not measured. If a dimension is absent, say it was not observed.
4. Write in English, in the tone of an internal design-system doc. No marketing fluff.
5. Return ONLY a JSON object with the exact keys described below. No markdown fences, no commentary.

Output JSON shape:
{
  "description": "one paragraph, <= 400 chars",
  "overview": "2-4 sentences describing the system",
  "keyCharacteristics": ["5-7 short bullets"],
  "colorGroups": {
    "brand": [{"token": "deep-green", "note": "where it is used"}],
    "surface": [{"token": "canvas", "note": "..."}],
    "text": [{"token": "ink", "note": "..."}],
    "semantic": [{"token": "hairline", "note": "..."}],
    "brandNote": "optional sentence",
    "surfaceNote": "optional sentence",
    "textNote": "optional sentence",
    "semanticNote": "optional sentence"
  },
  "gradientNote": "optional sentence, or empty string",
  "fontFamilies": [{"role": "Display", "family": "Name", "fallback": "system-ui"}],
  "typographyNotes": {"hero-display": "where this role is used"},
  "typographyPrinciples": ["3-5 bullets"],
  "spacingNote": "one sentence",
  "grid": ["3-5 bullets about layout and containers"],
  "whitespace": "one short paragraph",
  "elevationNote": "one sentence",
  "elevation": [{"level": "Flat", "treatment": "...", "use": "..."}],
  "radiusNotes": {"lg": "role of this radius"},
  "imageTreatment": "one sentence",
  "components": {"button-primary": "1-2 sentences on usage and structure"},
  "dos": ["5-7 bullets"],
  "donts": ["4-6 bullets"],
  "responsive": [{"name": "Mobile", "range": "<640px", "changes": "..."}],
  "touchTargets": "one sentence",
  "collapsing": ["3-4 bullets"],
  "iterationGuide": ["4-5 ordered steps"],
  "knownGaps": ["2-4 bullets"]
}`;

function isConfigured(config) {
  return !!(config && config.apiKey);
}

function parseJsonLoose(text) {
  if (!text) return null;
  let raw = String(text).trim();
  if (raw.startsWith('```')) {
    raw = raw.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '');
  }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * @param {object} evidence 测量结果（tokens + 结构 + 覆盖率）
 * @param {{apiKey:string, baseUrl?:string, model?:string, timeoutMs?:number}} config
 */
async function generateNarration(evidence, config) {
  const baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
  const model = config.model || DEFAULT_MODEL;
  const timeoutMs = config.timeoutMs || DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        max_tokens: 4000,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: `Measured facts:\n${JSON.stringify(evidence)}\n\nWrite the narrative JSON now.`
          }
        ]
      })
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`模型接口返回 HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }

    const payload = await res.json();
    const content = payload && payload.choices && payload.choices[0] && payload.choices[0].message
      ? payload.choices[0].message.content
      : '';
    const narration = parseJsonLoose(content);
    if (!narration || typeof narration.overview !== 'string') {
      throw new Error('模型返回的内容不是预期的 JSON 结构');
    }
    return narration;
  } finally {
    clearTimeout(timer);
  }
}

export { generateNarration, isConfigured };
