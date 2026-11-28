'use strict';

// 拉取某个 Claude 中转 Key 实际可用的模型，并对每个模型做一次真实探活。
// Key 只在本次请求内存里流转，不落盘、不写日志。

const PROBE_TIMEOUT_MS = Number(process.env.CLAUDE_MODEL_PROBE_TIMEOUT_MS) || 20_000;
const LIST_TIMEOUT_MS = Number(process.env.CLAUDE_MODEL_LIST_TIMEOUT_MS) || 15_000;
const PROBE_CONCURRENCY = Number(process.env.CLAUDE_MODEL_PROBE_CONCURRENCY) || 3;
const MAX_PROBE = Number(process.env.CLAUDE_MODEL_PROBE_MAX) || 40;

// Claude Code / Codex 侧会发出的模型名，作为自动映射的默认输入。
const DEFAULT_CLIENT_MODELS = [
  'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
  'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-4-5-20250929',
  'claude-haiku-4-5-20251001',
];

function normalizeBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) throw Object.assign(new Error('缺少 API 地址'), { statusCode: 400 });
  let url;
  try { url = new URL(raw); } catch { throw Object.assign(new Error('API 地址无效'), { statusCode: 400 }); }
  if (!['http:', 'https:'].includes(url.protocol)) throw Object.assign(new Error('API 地址只允许 http/https'), { statusCode: 400 });
  if (url.username || url.password || url.hash || url.search) throw Object.assign(new Error('API 地址不允许带凭据、查询参数或片段'), { statusCode: 400 });
  // 去掉 /v1、/messages、/models 尾巴，留出纯净前缀；不要用 url.pathname = ''（URL 会补成 '/'）。
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/(?:v1|messages|models)$/i, '').replace(/\/+$/, '');
  return { origin: url.origin, prefix };
}

function endpointOf(base, suffix) {
  return `${base.origin}${base.prefix}${suffix}`;
}

function authHeaders(authScheme, apiKey) {
  const headers = { 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
  if (authScheme === 'x-api-key') headers['x-api-key'] = apiKey;
  else headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

async function readText(response, limit = 512 * 1024) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); break; }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

// 只保留模型 ID，两种响应结构都吃：{data:[{id}]} 与 {models:[{name|id}]}。
function extractModelIds(text) {
  let payload;
  try { payload = JSON.parse(text); } catch { return []; }
  const rows = Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.models) ? payload.models
      : Array.isArray(payload) ? payload : [];
  const ids = [];
  for (const row of rows) {
    const id = typeof row === 'string' ? row : row?.id || row?.name || row?.model;
    if (typeof id !== 'string') continue;
    const clean = id.trim().replace(/^models\//, '');
    if (clean && clean.length <= 200) ids.push(clean);
  }
  return [...new Set(ids)];
}

function redactProbeText(value, secret) {
  let text = String(value || '');
  if (secret) text = text.split(secret).join('[REDACTED]');
  return text
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ak|rk|pk|key)-[A-Za-z0-9_-]{6,}/gi, '[REDACTED]')
    .replace(/\bnap_[A-Za-z0-9_-]{8,}/gi, '[REDACTED]');
}

async function listModels(base, apiKey, authScheme) {
  const url = endpointOf(base, '/v1/models');
  const attempts = [authScheme, authScheme === 'x-api-key' ? 'bearer' : 'x-api-key'];
  const failures = [];
  for (const scheme of attempts) {
    try {
      const response = await fetch(url, { headers: authHeaders(scheme, apiKey), signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
      const text = await readText(response);
      if (!response.ok) {
        failures.push(`HTTP ${response.status} ${redactProbeText(text, apiKey).slice(0, 160)}`);
        continue;
      }
      const ids = extractModelIds(text);
      if (ids.length) return { models: ids, endpoint: url, authScheme: scheme };
      failures.push('响应里没有模型列表');
    } catch (error) {
      failures.push(redactProbeText(error.message, apiKey).slice(0, 160));
    }
  }
  throw Object.assign(new Error(`拉取模型列表失败（${url}）：${failures.join('；')}`), { statusCode: 502 });
}

// 真实探活：发一次极短的 messages 请求，把 200 / 429 / 404 分类出来。
async function probeModel(base, apiKey, authScheme, model) {
  const started = Date.now();
  const url = endpointOf(base, '/v1/messages');
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: authHeaders(authScheme, apiKey),
      body: JSON.stringify({ model, max_tokens: 4, messages: [{ role: 'user', content: 'hi' }] }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const text = await readText(response, 8192);
    let message = '';
    try { message = redactProbeText(JSON.parse(text)?.error?.message || '', apiKey).slice(0, 160); } catch {}
    const status = response.status === 200 ? 'ok'
      : response.status === 429 ? 'rate_limited'
        : response.status === 404 ? 'missing'
          : response.status === 401 || response.status === 403 ? 'denied'
            : 'error';
    return { id: model, status, httpStatus: response.status, latencyMs: Date.now() - started, error: message };
  } catch (error) {
    const timeout = error?.name === 'TimeoutError';
    return { id: model, status: timeout ? 'timeout' : 'error', httpStatus: null, latencyMs: Date.now() - started, error: timeout ? '探活超时' : redactProbeText(error.message, apiKey).slice(0, 160) };
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, run));
  return results;
}

// 版本号抽出来，用于同族打分：opus-5-5 → [5,5]。
function versionOf(name) {
  const family = /(opus|sonnet|haiku)/i.exec(name)?.[1]?.toLowerCase() || '';
  const rest = name.slice(name.toLowerCase().indexOf(family) + family.length);
  const numbers = (rest.match(/\d+/g) || []).map(Number);
  return { family, numbers };
}

function scoreModel(client, upstream) {
  const a = client.toLowerCase();
  const b = upstream.toLowerCase();
  if (a === b) return 1000;
  const va = versionOf(a), vb = versionOf(b);
  if (!va.family || !vb.family || va.family !== vb.family) return 0;
  let score = 100;
  const maxLen = Math.max(va.numbers.length, vb.numbers.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (va.numbers[i] === vb.numbers[i]) score += 60;
    else if (va.numbers[i] != null && vb.numbers[i] != null) { score -= 45; break; }
    else score -= 15;
  }
  // 后缀偏好：-high / thinking 通常是有货的档位；纯同名反而可能 404。
  if (/-high\b/.test(b)) score += 25;
  if (/thinking/.test(b) && !/thinking/.test(a)) score += 15;
  // fable-5-dd-* 这类混淆名实际后端是 gemini / gpt，不适合冒充 Claude，重罚。
  if (/^claude-fable-5-dd-/.test(b)) score -= 400;
  return score;
}

// 同族全无匹配时的兜底：优先真正的 Claude 模型，绝不落到 fable 混淆名。
function fallbackTarget(probes, rank) {
  const usable = probes.filter(probe => rank[probe.status] > 0 && !/^claude-fable-5-dd-/.test(probe.id));
  const prefer = [/sonnet-4-6$/i, /sonnet/i, /opus/i, /haiku/i];
  for (const pattern of prefer) {
    const hit = usable.find(probe => pattern.test(probe.id));
    if (hit) return hit;
  }
  return null;
}

// 给每个客户端模型挑一个上游模型：优先 ok 的，其次 rate_limited，最后才用 missing。
function suggestMappings(clientModels, probes) {
  const rank = { ok: 3, rate_limited: 2, timeout: 1, error: 1, denied: 0, missing: 0 };
  const usable = probes.filter(probe => rank[probe.status] > 0);
  const fallback = fallbackTarget(probes, rank);
  // 可用性优先：能出字的同族模型压过同名的限流/失效模型。
  const availability = { ok: 200, rate_limited: 0, timeout: -60, error: -60, denied: -120, missing: -120 };
  const suggestions = [];
  for (const client of clientModels) {
    let best = null;
    for (const probe of usable) {
      const family = scoreModel(client, probe.id);
      // 只有同族（family > 0）才参与竞争；同族内再按可用性加权。
      if (family <= 0) continue;
      const score = family + (availability[probe.status] || 0);
      if (!best || score > best.score) best = { from: client, to: probe.id, score, status: probe.status };
    }
    // 同名且可用：客户端直接就能用，不需要任何改写。
    if (best && best.to === client && best.status === 'ok') continue;
    if (best && best.to !== client) {
      suggestions.push({ from: best.from, to: best.to, status: best.status });
    } else if (fallback && fallback.id !== client) {
      suggestions.push({ from: client, to: fallback.id, status: fallback.status });
    }
  }
  return suggestions;
}

// 主入口：拉列表 → 探活 → 给自动映射建议。
async function probeClaudeModels({ baseUrl, apiKey, authScheme = 'bearer', clientModels = [], probe = true }) {
  const key = String(apiKey || '').trim();
  if (key.length < 8) throw Object.assign(new Error('API Key 长度无效'), { statusCode: 400 });
  const base = normalizeBaseUrl(baseUrl);
  const listed = await listModels(base, key, authScheme);
  const scheme = listed.authScheme || authScheme;
  const targets = listed.models.slice(0, Math.max(1, MAX_PROBE));
  const probes = probe
    ? await mapWithConcurrency(targets, PROBE_CONCURRENCY, model => probeModel(base, key, scheme, model))
    : targets.map(id => ({ id, status: 'unprobed', httpStatus: null, latencyMs: null, error: '' }));
  const clients = [...new Set([...clientModels, ...DEFAULT_CLIENT_MODELS].map(item => String(item || '').trim()).filter(Boolean))].slice(0, 60);
  return {
    endpoint: listed.endpoint,
    authScheme: scheme,
    total: listed.models.length,
    probed: probes.length,
    models: probes,
    clientModels: clients,
    suggestions: suggestMappings(clients, probes),
  };
}

module.exports = { probeClaudeModels, suggestMappings, extractModelIds, normalizeBaseUrl, DEFAULT_CLIENT_MODELS };
