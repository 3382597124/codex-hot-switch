'use strict';
// Claude 线路热切换：独立存储 data/claude-routes.json，并支持从 Cockpit 导入账号。
const fs = require('fs');
const os = require('os');
const path = require('path');
const nodeCrypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const AUTH_SCHEMES = new Set(['bearer', 'x-api-key']);
const CLAUDE_HEADERS_TIMEOUT_MS = Number(process.env.CLAUDE_HEADERS_TIMEOUT_MS) || 120_000;
const CLAUDE_STREAM_IDLE_TIMEOUT_MS = Number(process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS) || 300_000;
const CLAUDE_PROBE_INTERVAL_MS = Number(process.env.CLAUDE_PRIMARY_PROBE_INTERVAL_MS) || 60_000;
const CLAUDE_PROBE_MAX_INTERVAL_MS = 15 * 60_000;
const CLAUDE_KEY_FAILOVER = new Map();

function claudeKeyFingerprint(account) {
  return `${account?.baseUrl || ''}\0${account?.apiKey || ''}\0${account?.fallbackApiKey || ''}`;
}

function resetClaudeKeyFailover(id) {
  if (id) CLAUDE_KEY_FAILOVER.delete(id);
  else CLAUDE_KEY_FAILOVER.clear();
}

function getClaudeKeyState(account) {
  if (!account?.id) return null;
  const fingerprint = claudeKeyFingerprint(account);
  const existing = CLAUDE_KEY_FAILOVER.get(account.id);
  if (existing && existing.fingerprint === fingerprint) return existing;
  const state = { fingerprint, mode: 'primary', nextProbeAt: 0, probeInFlight: false, failureCount: 0 };
  CLAUDE_KEY_FAILOVER.set(account.id, state);
  return state;
}

function selectClaudeKey(account) {
  const primary = String(account?.apiKey || '').trim();
  const fallback = String(account?.fallbackApiKey || '').trim();
  if (!fallback || !account?.id) return { role: 'primary', apiKey: primary, state: null };
  const state = getClaudeKeyState(account);
  if (state.mode === 'primary') return { role: 'primary', apiKey: primary, state };
  if (!state.probeInFlight && Date.now() >= state.nextProbeAt) {
    state.probeInFlight = true;
    return { role: 'probe', apiKey: primary, state };
  }
  return { role: 'fallback', apiKey: fallback, state };
}

function markClaudePrimaryFailed(account) {
  const state = getClaudeKeyState(account);
  if (!state) return;
  state.failureCount += 1;
  state.probeInFlight = false;
  const backoff = Math.min(CLAUDE_PROBE_MAX_INTERVAL_MS, CLAUDE_PROBE_INTERVAL_MS * (2 ** Math.max(0, state.failureCount - 1)));
  state.nextProbeAt = Date.now() + backoff;
  if (String(account?.fallbackApiKey || '').trim()) state.mode = 'fallback';
}

function markClaudePrimaryHealthy(account) {
  const state = getClaudeKeyState(account);
  if (!state) return;
  state.mode = 'primary';
  state.nextProbeAt = 0;
  state.probeInFlight = false;
  state.failureCount = 0;
}

// 模型映射文本：每行 “请求模型 => 上游模型”，也接受 -> 或 =；空行和 # 开头的注释忽略。
function parseModelMappings(value) {
  if (Array.isArray(value)) value = value.map(item => `${item?.from ?? ''} => ${item?.to ?? ''}`).join('\n');
  const mappings = new Map();
  for (const raw of String(value ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(\S+)\s*(?:=>|->|=)\s*(\S+)$/);
    if (!match) throw new Error(`模型映射格式应为“请求模型 => 上游模型”：${line.slice(0, 80)}`);
    if (match[1].length > 200 || match[2].length > 200) throw new Error('模型名称过长');
    mappings.delete(match[1]);
    mappings.set(match[1], match[2]);
  }
  if (mappings.size > 200) throw new Error('模型映射最多 200 条');
  return [...mappings].map(([from, to]) => ({ from, to }));
}

function defaultCockpitDir() {
  return path.join(os.homedir(), '.antigravity_cockpit');
}

function normalizeClaudeBaseUrl(value) {
  const raw = String(value || '').trim();
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('Claude API 地址无效'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash || parsed.search) {
    throw new Error('Claude API 地址必须是不带凭据、查询参数的 http(s) 地址');
  }
  // 代理按 Anthropic 原生路径 (/v1/messages) 转发，基础地址不保留结尾的 /v1。
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '')}`;
}

function decryptCockpitSecret(envelope, key) {
  if (envelope?.algorithm !== 'AES-256-GCM') throw new Error(`不支持的加密算法: ${envelope?.algorithm}`);
  const nonce = Buffer.from(String(envelope.nonce || ''), 'base64');
  const sealed = Buffer.from(String(envelope.ciphertext || ''), 'base64');
  if (nonce.length !== 12 || sealed.length <= 16) throw new Error('加密数据格式无效');
  const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

function readCockpitKey(dir) {
  const key = Buffer.from(fs.readFileSync(path.join(dir, 'secure-account-storage.key'), 'utf8').trim(), 'base64');
  if (key.length !== 32) throw new Error('Cockpit 密钥长度无效');
  return key;
}

// 返回包含明文 apiKey 的账号；仅供服务端导入使用，不得直接返回给前端。
function readCockpitAccounts(dir = defaultCockpitDir()) {
  const indexFile = path.join(dir, 'claude_accounts.json');
  if (!fs.existsSync(indexFile)) return [];
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const accounts = Array.isArray(index?.accounts) ? index.accounts : [];
  let key = null;
  return accounts.map(account => {
    const result = {
      cockpitId: String(account.id || ''),
      name: String(account.api_provider_name || account.organization_name || account.email || account.id || 'Claude'),
      baseUrl: '',
      apiKey: '',
      authScheme: AUTH_SCHEMES.has(account.desktop_gateway_auth_scheme) ? account.desktop_gateway_auth_scheme : 'bearer',
      models: Array.isArray(account.desktop_gateway_models) ? account.desktop_gateway_models.map(String) : [],
      modelMappings: Array.isArray(account.desktop_gateway_model_mappings)
        ? account.desktop_gateway_model_mappings
          .filter(item => item && item.desktopModel && item.upstreamModel)
          .map(item => ({ from: String(item.desktopModel), to: String(item.upstreamModel) }))
        : [],
      error: null,
    };
    try {
      if (!/^[\w-]+$/.test(result.cockpitId)) throw new Error('账号 ID 无效');
      key ||= readCockpitKey(dir);
      const secretFile = path.join(dir, 'claude_accounts', `${result.cockpitId}.json`);
      const secret = decryptCockpitSecret(JSON.parse(fs.readFileSync(secretFile, 'utf8')), key);
      result.apiKey = String(secret.api_key || '').trim();
      result.baseUrl = normalizeClaudeBaseUrl(secret.api_base_url || account.api_base_url);
      if (!result.apiKey) throw new Error('账号缺少 API Key');
    } catch (error) {
      result.error = error.message;
    }
    return result;
  });
}
function createClaudeStore(file, { protect = () => {}, writeAsync = null, cacheTtlMs = 1000 } = {}) {
  let cache = null;
  let cacheMtimeMs = -2;
  let cacheCheckedAt = 0;
  let mutationQueue = Promise.resolve();

  function cloneStore(store) {
    return {
      activeId: store.activeId || null,
      accounts: Array.isArray(store.accounts) ? store.accounts.map(item => JSON.parse(JSON.stringify(item))) : [],
    };
  }
  function read(force = false) {
    const now = Date.now();
    if (!force && cache && now - cacheCheckedAt < cacheTtlMs) return cache;
    let stat = null;
    try { stat = fs.statSync(file); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    cacheCheckedAt = now;
    if (!stat) {
      cache = { activeId: null, accounts: [] };
      cacheMtimeMs = -1;
      return cache;
    }
    if (cache && cacheMtimeMs === stat.mtimeMs) return cache;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    cache = { activeId: data.activeId || null, accounts: Array.isArray(data.accounts) ? data.accounts : [] };
    cacheMtimeMs = stat.mtimeMs;
    return cache;
  }
  function refreshCacheAfterWrite(store) {
    cache = cloneStore(store);
    try { cacheMtimeMs = fs.statSync(file).mtimeMs; } catch { cacheMtimeMs = -2; }
    cacheCheckedAt = Date.now();
  }
  function write(store) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${nodeCrypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
      protect(tmp);
      fs.renameSync(tmp, file);
      protect(file);
      refreshCacheAfterWrite(store);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
  }
  function runAsyncMutation(transform) {
    const pending = mutationQueue.then(async () => {
      const store = cloneStore(read(true));
      const before = JSON.stringify(store);
      const outcome = transform(store);
      if (outcome === null) return null;
      if (JSON.stringify(store) !== before) {
        if (typeof writeAsync === 'function') {
          await fs.promises.mkdir(path.dirname(file), { recursive: true });
          await writeAsync(store);
          refreshCacheAfterWrite(store);
        } else {
          write(store);
        }
      }
      return outcome;
    });
    mutationQueue = pending.catch(() => {});
    return pending;
  }
  function active() {
    const store = read();
    return store.accounts.find(account => account.id === store.activeId) || null;
  }
  function applyActivate(store, id) {
    if (!store.accounts.some(account => account.id === id)) return null;
    store.activeId = id;
    return store;
  }
  function activate(id) {
    const store = cloneStore(read(true));
    if (!applyActivate(store, id)) return null;
    write(store);
    return store;
  }
  function activateAsync(id) {
    return runAsyncMutation(store => applyActivate(store, id));
  }
  function applyRemove(store, id) {
    const before = store.accounts.length;
    store.accounts = store.accounts.filter(account => account.id !== id);
    if (store.accounts.length === before) return null;
    if (store.activeId === id) store.activeId = store.accounts[0]?.id || null;
    resetClaudeKeyFailover(id);
    return store;
  }
  function remove(id) {
    const store = cloneStore(read(true));
    if (!applyRemove(store, id)) return null;
    write(store);
    return store;
  }
  function removeAsync(id) {
    return runAsyncMutation(store => applyRemove(store, id));
  }
  function nextFields(input, existing = {}) {
    const fields = {};
    if (Object.hasOwn(input, 'name')) {
      const name = String(input.name || '').trim();
      if (!name) throw new Error('线路名称不能为空');
      fields.name = name.slice(0, 120);
    }
    if (Object.hasOwn(input, 'baseUrl') && String(input.baseUrl || '').trim()) fields.baseUrl = normalizeClaudeBaseUrl(input.baseUrl);
    if (Object.hasOwn(input, 'authScheme')) {
      if (!AUTH_SCHEMES.has(input.authScheme)) throw new Error('认证方式只能是 bearer 或 x-api-key');
      fields.authScheme = input.authScheme;
    }
    if (Object.hasOwn(input, 'apiKey')) {
      const apiKey = String(input.apiKey || '').trim();
      if (apiKey) fields.apiKey = apiKey;
    }
    if (Object.hasOwn(input, 'models')) {
      fields.models = Array.isArray(input.models) ? [...new Set(input.models.map(v => String(v).trim()).filter(Boolean))] : [];
    }
    const next = { ...existing, ...fields };
    // accountToken: New API 系统访问令牌(nap_...)，用于读账户真实余额 quota；
    // accountUserId: 配套的 New-API-User 用户 ID。填了就走账户 quota，不填走 sk-key billing。
    for (const key of ['officialUrl', 'balancePath', 'fallbackApiKey', 'accountToken', 'accountUserId']) {
      if (!Object.hasOwn(input, key)) continue;
      const value = String(input[key] || '').trim();
      if (value) next[key] = value; else delete next[key];
    }
    if (Object.hasOwn(input, 'allowCrossOriginBalance')) {
      if (input.allowCrossOriginBalance === true) next.allowCrossOriginBalance = true;
      else delete next.allowCrossOriginBalance;
    }
    // 本地映射与 Cockpit 导入的 modelMappings 分开保存，重复导入不会覆盖。
    if (Object.hasOwn(input, 'customModelMappings')) {
      const mappings = parseModelMappings(input.customModelMappings);
      if (mappings.length) next.customModelMappings = mappings; else delete next.customModelMappings;
    }
    if (!next.name) throw new Error('线路名称不能为空');
    if (!next.baseUrl) throw new Error('Claude API 地址不能为空');
    if (!next.apiKey) throw new Error('主 API Key 不能为空');
    return next;
  }
  // 手动新增线路；check 可在写入前做额外校验（如余额接口同源检查）。
  function applyAdd(store, input, check) {
    const account = nextFields(input, { id: nodeCrypto.randomUUID(), authScheme: 'bearer', models: [], modelMappings: [], source: 'manual', createdAt: new Date().toISOString() });
    check(account);
    store.accounts.push(account);
    if (!store.activeId) store.activeId = account.id;
    return { store, account };
  }
  function add(input, { check = () => {} } = {}) {
    const store = cloneStore(read(true));
    const outcome = applyAdd(store, input, check);
    write(store);
    return outcome;
  }
  function addAsync(input, { check = () => {} } = {}) {
    return runAsyncMutation(store => applyAdd(store, input, check));
  }
  function applyUpdate(store, id, input, check) {
    const index = store.accounts.findIndex(account => account.id === id);
    if (index < 0) return null;
    const account = nextFields(input, store.accounts[index]);
    check(account);
    store.accounts[index] = account;
    resetClaudeKeyFailover(id);
    return { store, account };
  }
  function update(id, input, { check = () => {} } = {}) {
    const store = cloneStore(read(true));
    const outcome = applyUpdate(store, id, input, check);
    if (!outcome) return null;
    write(store);
    return outcome;
  }
  function updateAsync(id, input, { check = () => {} } = {}) {
    return runAsyncMutation(store => applyUpdate(store, id, input, check));
  }
  // 以 Cockpit 账号 ID 去重：已导入的账号更新 Key/地址/模型，保留本地 ID。
  function applyImportAccounts(store, items, source) {
    const summary = { added: 0, updated: 0, skipped: [] };
    const now = new Date().toISOString();
    for (const item of items) {
      if (item.error || !item.apiKey || !item.baseUrl) {
        summary.skipped.push({ name: item.name, reason: item.error || '缺少地址或 Key' });
        continue;
      }
      const existing = store.accounts.find(account => item.cockpitId && account.cockpitId === item.cockpitId);
      const fields = {
        name: item.name, baseUrl: item.baseUrl, apiKey: item.apiKey, authScheme: item.authScheme,
        models: item.models, modelMappings: item.modelMappings, source, cockpitId: item.cockpitId || null, importedAt: now,
      };
      if (existing) { Object.assign(existing, fields); resetClaudeKeyFailover(existing.id); summary.updated += 1; }
      else { store.accounts.push({ id: nodeCrypto.randomUUID(), ...fields }); summary.added += 1; }
    }
    if (!store.activeId && store.accounts.length) store.activeId = store.accounts[0].id;
    return { store, summary };
  }
  function importAccounts(items, { source = 'cockpit' } = {}) {
    const store = cloneStore(read(true));
    const outcome = applyImportAccounts(store, items, source);
    write(store);
    return outcome;
  }
  function importAccountsAsync(items, { source = 'cockpit' } = {}) {
    return runAsyncMutation(store => applyImportAccounts(store, items, source));
  }
  return {
    file, read, write, active,
    activate, activateAsync,
    remove, removeAsync,
    add, addAsync,
    update, updateAsync,
    importAccounts, importAccountsAsync,
  };
}

function maskKey(key) {
  const value = String(key || '');
  return value.length > 8 ? `${value.slice(0, 3)}…${value.slice(-4)}` : (value ? '••••' : '');
}

function publicClaudeAccount(account, activeId) {
  return {
    id: account.id, name: account.name, baseUrl: account.baseUrl, authScheme: account.authScheme,
    keyPreview: maskKey(account.apiKey), fallbackKeyPreview: maskKey(account.fallbackApiKey), hasFallbackKey: Boolean(account.fallbackApiKey),
    officialUrl: account.officialUrl || '', balancePath: account.balancePath || '', allowCrossOriginBalance: account.allowCrossOriginBalance === true,
    accountTokenPreview: maskKey(account.accountToken), hasAccountToken: Boolean(account.accountToken), accountUserId: account.accountUserId || '',
    models: account.models || [], modelMappingCount: (account.modelMappings || []).length,
    customModelMappings: (account.customModelMappings || []).map(({ from, to }) => ({ from, to })),
    modelMappings: effectiveModelMappings(account),
    source: account.source || 'manual', cockpitId: account.cockpitId || null, importedAt: account.importedAt || null,
    active: account.id === activeId,
  };
}

function publicClaudeStore(store) {
  return { activeId: store.activeId, accounts: store.accounts.map(account => publicClaudeAccount(account, store.activeId)) };
}

// 本地映射优先于 Cockpit 导入的映射。
function mapModel(account, model) {
  if (typeof model !== 'string') return model;
  const hit = (account.customModelMappings || []).find(item => item.from === model)
    || (account.modelMappings || []).find(item => item.from === model);
  return hit ? hit.to : model;
}

// 实际生效且会改名的映射；Cockpit 导入的同名映射（a → a）不影响转发，不展示。
function effectiveModelMappings(account) {
  const custom = account.customModelMappings || [];
  const overridden = new Set(custom.map(item => item.from));
  return [...custom, ...(account.modelMappings || []).filter(item => !overridden.has(item.from))]
    .filter(item => item.from !== item.to).map(({ from, to }) => ({ from, to }));
}

// 仅改写 JSON 请求体顶层 model 字段，其余字节保持原样语义。
function rewriteModel(account, body) {
  if (!body?.length || !(account.modelMappings?.length || account.customModelMappings?.length)) return body;
  try {
    const value = JSON.parse(body.toString('utf8'));
    if (!value || typeof value !== 'object' || typeof value.model !== 'string') return body;
    const mapped = mapModel(account, value.model);
    if (mapped === value.model) return body;
    value.model = mapped;
    return Buffer.from(JSON.stringify(value));
  } catch {
    return body;
  }
}

// ── messages 形状净化 ──────────────────────────────────────────────
// 上游 Anthropic 兼容层对 messages 的要求比 Claude Code 自己严，下列形状
// 一律回同一句没有任何信息量的 400：
//   invalid_request_error "The request could not be processed. Check the
//   request parameters and use the request ID when contacting support."
//
//   1) thinking 块的 signature 对不上 —— 换线路、换账号、历史上游换过提供商
//   2) 末尾是 assistant       —— fork / 重放 / 预填充会长出这种历史
//   3) 相邻同角色消息         —— 上下文压缩、跨会话拼接之后
//   4) tool_use 缺配对 tool_result，或残留孤儿 tool_result
//
// 两条硬约束（都是踩过坑才确认的）：
//   A. thinking 的 signature 是对「该轮之前的内容」算的。只要在历史中间增删改
//      任何一条，其后所有签名全部失效，上游照样 400。
//   B. Claude Code 会在 messages 里插入 role:"system" 的条目，并给单条消息挂
//      output_config 之类的额外字段。把这些条目丢掉、或把它们的 content 在
//      string / array 之间改写，等于凭空造出新的非法形状，同样 400。
//
// 所以这里的策略是「最小改动」：
//   - 非 user / assistant 的条目原样透传，不碰
//   - 没改动过的消息保留原对象（含全部额外字段、原始 content 形态）
//   - 只修尾部时不剥 thinking，签名继续有效
//   - 必须动中间时才剥 thinking（此时签名本来也全废了）
function sanitizeMessages(list, { stripThinking = true } = {}) {
  if (!Array.isArray(list) || !list.length) return list;

  const blocksOf = (raw) => (Array.isArray(raw.content)
    ? raw.content
    : (typeof raw.content === 'string' ? [{ type: 'text', text: raw.content }] : []));

  const dropThinking = (raw) => {
    if (!Array.isArray(raw.content)) return raw;
    const kept = raw.content.filter(b => b && typeof b === 'object'
      && b.type !== 'thinking' && b.type !== 'redacted_thinking');
    return kept.length === raw.content.length ? raw : { ...raw, content: kept };
  };

  const isChat = (raw) => raw && typeof raw === 'object' && (raw.role === 'user' || raw.role === 'assistant');

  // 把末尾的 assistant 折成一条 user 续接消息；只碰尾部，前面一条都不动。
  const tailOnly = (rows) => {
    const out = rows.slice();
    let changed = false;
    while (out.length && isChat(out[out.length - 1]) && out[out.length - 1].role === 'assistant') {
      const tailRow = out.pop();
      const text = blocksOf(tailRow).map(b => (typeof b.text === 'string' ? b.text : '')).join('\n').trim();
      const carried = { type: 'text', text: text ? `继续。你上一条回复是：\n${text}` : '继续。' };
      const prev = out[out.length - 1];
      if (prev && isChat(prev) && prev.role === 'user') {
        const prevBlocks = Array.isArray(prev.content) ? prev.content : blocksOf(prev);
        out[out.length - 1] = { ...prev, content: prevBlocks.concat(carried) };
      } else {
        out.push({ role: 'user', content: [carried] });
      }
      changed = true;
    }
    return { rows: out, changed };
  };

  // 这份历史现在能不能被上游直接接受：严格交替、tool 全配对、末尾是 user。
  const isAcceptable = (rows) => {
    const chat = rows.filter(isChat);
    if (!chat.length) return false;
    if (chat[chat.length - 1].role !== 'user') return false;
    let allowed = new Set();
    for (let i = 0; i < chat.length; i += 1) {
      const row = chat[i];
      if (i > 0 && row.role === chat[i - 1].role) return false;
      const blocks = blocksOf(row);
      if (row.role === 'assistant') {
        allowed = new Set(blocks.filter(b => b.type === 'tool_use' && b.id).map(b => b.id));
        const next = chat[i + 1];
        if (!next) return false;
        const answered = new Set(blocksOf(next).filter(b => b.type === 'tool_result').map(b => b.tool_use_id));
        if ([...allowed].some(id => !answered.has(id))) return false;
        continue;
      }
      for (const b of blocks) if (b.type === 'tool_result' && !allowed.has(b.tool_use_id)) return false;
      allowed = new Set();
    }
    return true;
  };

  const working = stripThinking ? list.map(dropThinking) : list;

  // 第一档：只修尾部就够 → 前面每一条连同签名原样保留。
  const first = tailOnly(working);
  if (!first.changed && isAcceptable(working)) return list;
  if (first.changed && isAcceptable(first.rows)) return first.rows;

  // 第二档：中间也要改，签名反正全废，剥掉 thinking 才能过。
  const stripped = list.map(dropThinking);
  const merged = [];
  for (const row of stripped) {
    if (!isChat(row)) { merged.push(row); continue; }
    const prev = merged[merged.length - 1];
    if (prev && isChat(prev) && prev.role === row.role) {
      merged[merged.length - 1] = { ...prev, content: blocksOf(prev).concat(blocksOf(row)) };
    } else {
      merged.push(row);
    }
  }

  // 补 tool_result：assistant 里每个 tool_use 后面必须紧跟一条 user 结果。
  for (let i = 0; i < merged.length; i += 1) {
    const row = merged[i];
    if (!isChat(row) || row.role !== 'assistant') continue;
    const uses = blocksOf(row).filter(b => b.type === 'tool_use' && b.id);
    if (!uses.length) continue;
    const next = merged[i + 1];
    const answered = new Set();
    if (next && isChat(next) && next.role === 'user') {
      for (const b of blocksOf(next)) if (b.type === 'tool_result') answered.add(b.tool_use_id);
    }
    const missing = uses.filter(b => !answered.has(b.id));
    if (!missing.length) continue;
    const filler = missing.map(b => ({ type: 'tool_result', tool_use_id: b.id, content: '(no result)' }));
    if (next && isChat(next) && next.role === 'user') {
      merged[i + 1] = { ...next, content: blocksOf(next).concat(filler) };
    } else {
      merged.splice(i + 1, 0, { role: 'user', content: filler });
    }
  }

  // 丢孤儿 tool_result：前面那条 assistant 里没有对应 tool_use 的结果块同样会被拒。
  const paired = [];
  let allowed = new Set();
  for (const row of merged) {
    if (!isChat(row)) { paired.push(row); continue; }
    const blocks = blocksOf(row);
    if (row.role === 'assistant') {
      allowed = new Set(blocks.filter(b => b.type === 'tool_use' && b.id).map(b => b.id));
      paired.push(row);
      continue;
    }
    const kept = blocks.filter(b => b.type !== 'tool_result' || allowed.has(b.tool_use_id));
    if (kept.length) paired.push(kept.length === blocks.length ? row : { ...row, content: kept });
    allowed = new Set();
  }

  // 最后再修一次尾部，并合并折叠后可能出现的相邻同角色。
  const finalRows = [];
  for (const row of tailOnly(paired).rows) {
    const prev = finalRows[finalRows.length - 1];
    if (prev && isChat(prev) && isChat(row) && prev.role === row.role) {
      finalRows[finalRows.length - 1] = { ...prev, content: blocksOf(prev).concat(blocksOf(row)) };
    } else {
      finalRows.push(row);
    }
  }
  return finalRows.length ? finalRows : list;
}

// 净化结果只作用于 messages；失败或没有 messages 时原样放行。
// stripThinking 默认 false：同一条线路上 Claude 自己签发的签名是有效的，
// 思考链不该被无条件丢掉；只有 400 之后的重试才升级成 true。
const STRIP_THINKING_MEMORY = new Map(); // accountId -> 到期时间戳
const STRIP_THINKING_TTL_MS = 30 * 60 * 1000;
function stripThinkingRemembered(accountId) {
  const until = STRIP_THINKING_MEMORY.get(accountId);
  if (!until) return false;
  if (Date.now() > until) { STRIP_THINKING_MEMORY.delete(accountId); return false; }
  return true;
}
function rememberStripThinking(accountId) {
  if (accountId) STRIP_THINKING_MEMORY.set(accountId, Date.now() + STRIP_THINKING_TTL_MS);
}
function sanitizeBody(account, body, { stripThinking } = {}) {
  if (!body?.length) return body;
  const strip = stripThinking !== undefined
    ? stripThinking
    : (account?.stripThinking === true || stripThinkingRemembered(account?.id));
  let value;
  try { value = JSON.parse(body.toString('utf8')); } catch { return body; }
  if (!value || typeof value !== 'object' || !Array.isArray(value.messages)) return body;
  const next = sanitizeMessages(value.messages, { stripThinking: strip });
  if (next === value.messages) return body;
  value.messages = next;
  return Buffer.from(JSON.stringify(value));
}

const HOP_BY_HOP = new Set(['connection', 'content-length', 'expect', 'host', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'cookie', 'forwarded',
  'authorization', 'x-api-key', 'x-hot-switch-admin-token', 'x-hot-switch-proxy-token', 'accept-encoding']);

function upstreamHeaders(reqHeaders, account, apiKeyOverride) {
  const dynamic = new Set(String(reqHeaders.connection || '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean));
  const headers = {};
  for (const [key, value] of Object.entries(reqHeaders)) {
    if (value === undefined || HOP_BY_HOP.has(key) || dynamic.has(key) || key.startsWith('x-forwarded-')) continue;
    headers[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  const activeKey = apiKeyOverride || account.apiKey;
  if (account.authScheme === 'x-api-key') headers['x-api-key'] = activeKey;
  else headers.authorization = `Bearer ${activeKey}`;
  if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
  return headers;
}

// 内存保留最近的 Claude 请求耗时，仅记录元数据，不保存请求正文或 Key。
const MAX_RECENT = 50;
const recentRequests = [];
function bodyModel(body) {
  try {
    const value = JSON.parse(body.toString('utf8'));
    return { model: typeof value?.model === 'string' ? value.model : null, stream: value?.stream === true };
  } catch { return { model: null, stream: false }; }
}
function createClaudeTiming(account, req, path, raw) {
  const started = Date.now();
  const parsed = raw?.length ? bodyModel(raw) : { model: null, stream: false };
  const mappedModel = mapModel(account, parsed.model);
  const entry = {
    id: nodeCrypto.randomUUID(), routeId: account.id, routeName: account.name, method: req.method, path,
    startedAt: new Date(started).toISOString(), stream: parsed.stream, requestedModel: parsed.model,
    mappedModel: mappedModel !== parsed.model ? mappedModel : null,
    upstreamModel: null, status: null, outcome: 'pending', error: null,
    timing: { upstreamHeadersMs: null, firstByteMs: null, firstTokenMs: null, totalMs: null },
    usage: null,
  };
  recentRequests.unshift(entry);
  recentRequests.length = Math.min(recentRequests.length, MAX_RECENT);
  let tail = '';
  const since = () => Date.now() - started;
  const scan = text => {
    // 只保留最近 4KB 的尾部做匹配，避免无界缓冲。
    tail = (tail + text).slice(-4096);
    if (!entry.upstreamModel) {
      const hit = tail.match(/"model"\s*:\s*"([^"]{1,200})"/);
      if (hit) entry.upstreamModel = hit[1];
    }
    if (entry.timing.firstTokenMs === null && /content_block_delta|"text"\s*:\s*"[^"]/.test(text)) entry.timing.firstTokenMs = since();
    const input = tail.match(/"input_tokens"\s*:\s*(\d+)/g);
    const output = tail.match(/"output_tokens"\s*:\s*(\d+)/g);
    if (input || output) {
      entry.usage ||= {};
      if (input) entry.usage.inputTokens = Number(input.at(-1).replace(/\D+/g, ''));
      if (output) entry.usage.outputTokens = Number(output.at(-1).replace(/\D+/g, ''));
    }
  };
  let errorText = '';
  return {
    entry,
    headers(status) { entry.status = status; entry.timing.upstreamHeadersMs = since(); },
    chunk(buffer) {
      if (entry.timing.firstByteMs === null) entry.timing.firstByteMs = since();
      const text = buffer.toString('utf8');
      // 上游返回错误状态时保留前 2KB 正文，用于在详情页显示失败原因。
      if (entry.status >= 400 && errorText.length < 2048) errorText += text.slice(0, 2048 - errorText.length);
      scan(text);
    },
    finish(outcome, error) {
      if (entry.outcome !== 'pending') return;
      entry.timing.totalMs = since();
      entry.outcome = outcome;
      if (outcome === 'upstream_status' && errorText) error = `${error}: ${upstreamErrorMessage(errorText)}`;
      if (error) entry.error = redactSecrets(String(error), account).slice(0, 240);
    },
  };
}
function upstreamErrorMessage(text) {
  try {
    const body = JSON.parse(text);
    const message = body?.error?.message ?? body?.message ?? body?.error;
    if (typeof message === 'string' && message.trim()) return message.trim();
  } catch {}
  return text.replace(/\s+/g, ' ').trim();
}
// 部分上游会在错误信息里回显 Key，记录前统一打码。
function redactSecrets(text, account) {
  let result = String(text || '');
  for (const secret of [account?.apiKey, account?.fallbackApiKey, account?.accountToken]) {
    if (secret) result = result.split(secret).join('***');
  }
  return result
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer ***')
    .replace(/\b(sk|ak|rk|pk|key)-[A-Za-z0-9_-]{6,}/gi, '$1-***')
    .replace(/\bnap_[A-Za-z0-9_-]{8,}/gi, 'nap_***')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza***');
}

// 把 /claude/<path> 转发到当前激活的 Claude 线路，流式透传响应（支持主备 Key 自动容灾与流空闲超时保护）。
async function proxyClaude(req, res, {
  store,
  readBody,
  fetchFn = fetch,
  prefix = '/claude',
  headersTimeoutMs = CLAUDE_HEADERS_TIMEOUT_MS,
  streamIdleTimeoutMs = CLAUDE_STREAM_IDLE_TIMEOUT_MS,
}) {
  const account = store.active();
  const sendError = (status, message, type) => {
    const safeMessage = redactSecrets(message, account);
    const body = JSON.stringify({ type: 'error', error: { type, message: safeMessage } });
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };
  if (!account) return sendError(503, '尚未选择 Claude 线路', 'hot_switch_no_claude_route');
  const incoming = new URL(req.url, 'http://localhost');
  const suffix = incoming.pathname.slice(prefix.length) || '/';
  const url = `${account.baseUrl}${suffix}${incoming.search}`;
  const raw = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req);
  // 先净化 messages（修 400），再套模型映射，顺序不能反。
  const body = raw ? rewriteModel(account, sanitizeBody(account, raw)) : undefined;
  const timing = createClaudeTiming(account, req, suffix, raw);
  const controller = new AbortController();
  let timeoutReason = null;
  let headersTimer = null;
  let idleTimer = null;
  const clearTimers = () => {
    clearTimeout(headersTimer);
    clearTimeout(idleTimer);
    headersTimer = null;
    idleTimer = null;
  };
  const armHeadersTimer = () => {
    clearTimeout(headersTimer);
    if (headersTimeoutMs > 0) {
      headersTimer = setTimeout(() => {
        timeoutReason = 'headers_timeout';
        controller.abort(new Error(`Claude 上游响应头超过 ${headersTimeoutMs}ms 超时`));
      }, headersTimeoutMs);
      headersTimer.unref?.();
    }
  };
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    if (streamIdleTimeoutMs > 0) {
      idleTimer = setTimeout(() => {
        timeoutReason = 'stream_idle_timeout';
        controller.abort(new Error(`Claude 上游流空闲超过 ${streamIdleTimeoutMs}ms 超时`));
      }, streamIdleTimeoutMs);
      idleTimer.unref?.();
    }
  };
  const abort = () => {
    if (!res.writableEnded) {
      clearTimers();
      controller.abort();
      timing.finish('client_disconnected');
    }
  };
  res.once('close', abort);

  let keyAttempt = selectClaudeKey(account);
  let activeKey = keyAttempt.apiKey;
  timing.entry.keyRole = keyAttempt.role === 'probe' ? 'primary' : keyAttempt.role;

  let response;
  armHeadersTimer();
  try {
    response = await fetchFn(url, { method: req.method, headers: upstreamHeaders(req.headers, account, activeKey), body, signal: controller.signal });
  } catch (error) {
    clearTimers();
    res.off('close', abort);
    if (keyAttempt.state?.probeInFlight) keyAttempt.state.probeInFlight = false;
    if (timeoutReason === 'headers_timeout') {
      timing.finish('headers_timeout', `响应头超时 (${headersTimeoutMs}ms)`);
      return sendError(504, `Claude 上游响应头超过 ${headersTimeoutMs}ms 超时`, 'hot_switch_upstream_timeout');
    }
    if (controller.signal.aborted) return;
    timing.finish('upstream_error', error.message);
    return sendError(502, `Claude 上游连接失败: ${error.message}`, 'hot_switch_upstream_error');
  }

  // 主 Key 返回 401/403/429 且配置了备用 Key 时，自动无感切换到备用 Key 重试一次。
  const fallbackKey = String(account.fallbackApiKey || '').trim();
  if ([401, 403, 429].includes(response.status) && (keyAttempt.role === 'primary' || keyAttempt.role === 'probe')) {
    markClaudePrimaryFailed(account);
    if (fallbackKey && fallbackKey !== activeKey && !controller.signal.aborted) {
      try { await response.body?.cancel?.(); } catch {}
      activeKey = fallbackKey;
      timing.entry.keyRole = 'fallback';
      timing.entry.keyFailover = true;
      armHeadersTimer();
      const fallbackRes = await fetchFn(url, { method: req.method, headers: upstreamHeaders(req.headers, account, activeKey), body, signal: controller.signal }).catch(() => null);
      if (fallbackRes) response = fallbackRes;
    }
  } else if (keyAttempt.role === 'probe') {
    if (response.status < 400) markClaudePrimaryHealthy(account);
    else if (keyAttempt.state) keyAttempt.state.probeInFlight = false;
  }

  // 上游对 messages 形状的拒绝永远是一句无信息量的 400。结构修过还 400，
  // 就升级成「连思考块一起剥掉」再打一次——换过线路的旧会话签名对不上，
  // 只有这一档能救回来。重试只在响应还没写给下游时做，流一旦开始就无法回滚。
  if (raw && response.status === 400 && !controller.signal.aborted) {
    const escalated = rewriteModel(account, sanitizeBody(account, raw, { stripThinking: true }));
    if (escalated && !escalated.equals(body || Buffer.alloc(0))) {
      // 先放掉这次的 400 正文，避免连接悬着。
      try { await response.body?.cancel?.(); } catch {}
      armHeadersTimer();
      const retry = await fetchFn(url, { method: req.method, headers: upstreamHeaders(req.headers, account, activeKey), body: escalated, signal: controller.signal }).catch(() => null);
      if (retry) {
        response = retry;
        // 剥离思考块救回来一次，就为这条线路记 30 分钟，后续请求直接走这一档，
        // 免得每次都先吃一个 400 等一会儿。
        if (retry.ok) { timing.entry.retriedAfterSanitize = true; rememberStripThinking(account.id); }
      }
    }
  }
  clearTimeout(headersTimer);
  headersTimer = null;

  const headers = {};
  response.headers.forEach((value, key) => {
    if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie'].includes(key)) headers[key] = value;
  });
  headers['x-hot-switch-claude-route'] = encodeURIComponent(account.name);
  timing.headers(response.status);
  res.writeHead(response.status, headers);
  armIdleTimer();
  const observer = new Transform({
    transform(chunk, _enc, done) {
      armIdleTimer();
      timing.chunk(chunk);
      done(null, chunk);
    },
  });
  try {
    if (response.body) await pipeline(Readable.fromWeb(response.body), observer, res);
    else res.end();
    timing.finish(response.ok ? 'completed' : 'upstream_status', response.ok ? null : `HTTP ${response.status}`);
  } catch (error) {
    timing.finish(timeoutReason === 'stream_idle_timeout' ? 'stream_idle_timeout' : 'stream_error', error?.message);
    if (!res.destroyed) res.destroy();
  } finally {
    clearTimers();
    res.off('close', abort);
  }
}

module.exports = {
  defaultCockpitDir,
  normalizeClaudeBaseUrl,
  decryptCockpitSecret,
  readCockpitAccounts,
  createClaudeStore,
  resetClaudeKeyFailover,
  publicClaudeStore,
  publicClaudeAccount,
  maskKey,
  parseModelMappings,
  mapModel,
  rewriteModel,
  sanitizeMessages,
  sanitizeBody,
  upstreamHeaders,
  proxyClaude,
  recentRequests,
};
