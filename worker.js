import { analyzeSite } from './lib/analyze.js';

/**
 * Cloudflare Worker 入口。
 * - POST /api/analyze 走分析逻辑（与 lib/analyze.js 完全一致）
 * - 其余请求交给静态资源绑定 env.ASSETS
 * 若以「独立 API Worker」方式部署（不绑定 ASSETS），非 /api/* 请求返回 404。
 */

const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT = { windowMs: 60 * 1000, max: 10 };

// 注意：仅当前 isolate 内存计数的尽力限流，不是全局精确限流。
const buckets = new Map();

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

function clientIp(request) {
  const forwarded = request.headers.get('x-forwarded-for');
  return (
    request.headers.get('cf-connecting-ip') ||
    (forwarded ? forwarded.split(',')[0].trim() : '') ||
    'unknown'
  );
}

function isRateLimited(ip) {
  const now = Date.now();
  const bucket = buckets.get(ip) || { start: now, count: 0 };
  if (now - bucket.start > RATE_LIMIT.windowMs) {
    bucket.start = now;
    bucket.count = 0;
  }
  bucket.count += 1;
  buckets.set(ip, bucket);

  if (buckets.size > 5000) {
    for (const [key, value] of buckets) {
      if (now - value.start > RATE_LIMIT.windowMs) buckets.delete(key);
    }
  }
  return bucket.count > RATE_LIMIT.max;
}

function llmConfig(env) {
  return {
    apiKey: env && env.LLM_API_KEY ? String(env.LLM_API_KEY) : '',
    baseUrl: env && env.LLM_BASE_URL ? String(env.LLM_BASE_URL) : '',
    model: env && env.LLM_MODEL ? String(env.LLM_MODEL) : ''
  };
}

async function handleAnalyze(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ ok: false, error: '仅支持 POST 请求。' }, 405);
  }

  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return jsonResponse({ ok: false, error: '请求体过大。' }, 413);
  }

  if (isRateLimited(clientIp(request))) {
    return jsonResponse({ ok: false, error: '请求过于频繁，请稍后再试。' }, 429);
  }

  let payload;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: '请求体过大。' }, 413);
    }
    payload = JSON.parse(raw || '{}');
  } catch {
    return jsonResponse({ ok: false, error: '请求格式不正确。' }, 400);
  }

  if (!payload || !payload.url || typeof payload.url !== 'string') {
    return jsonResponse({ ok: false, error: '请输入要分析的网站地址。' }, 400);
  }

  try {
    const result = await analyzeSite(payload.url, {
      ai: payload.ai !== false,
      llm: llmConfig(env)
    });
    return jsonResponse({ ok: true, data: result });
  } catch (err) {
    const message =
      err && err.name === 'AbortError'
        ? '目标站点响应超时，请稍后重试或换一个地址。'
        : (err && err.message) || '分析失败，请稍后重试。';
    const status = err && err.code === 'TARGET_UNREACHABLE' ? 502 : 422;
    return jsonResponse({ ok: false, error: message }, status);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/analyze') {
      return handleAnalyze(request, env);
    }

    if (url.pathname === '/api/capabilities') {
      return jsonResponse({
        ok: true,
        data: { ai: Boolean(llmConfig(env).apiKey) }
      });
    }

    if (url.pathname === '/healthz') {
      return jsonResponse({ ok: true, service: 'design-md-studio' });
    }

    if (env && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
};
