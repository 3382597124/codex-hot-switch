const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const nodeCrypto = require('crypto');
const { spawnSync } = require('child_process');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { readRouting, invalidateRoutingCache, createTiming, recentRequests, sanitizeDiagnosticError, PROCESS_STARTED_AT } = require('./diagnostics');
const { createDiagnosticLog } = require('./diagnostic-log');
const { discoverModels, generateContent, handleDiscoverModels, handleDetectStream, normalizeReasoningEffort, REASONING_EFFORTS } = require('./api-detect');
const { readCatalogModelIds, importModels } = require('./model-catalog');
const claudeRoutes = require('./claude-account-manager');
const claudeModelProbe = require('./claude-model-probe');
const { createAtomicConfigWriter } = require('./async-config-writer');
const { detectCodexRelays, publicCodexDetection, upsertRelayIntoStore } = require('./codex-import');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 17890);
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'configs.json');
const INDEX_FILE = path.join(ROOT, 'public', 'index.html');
const LOCAL_ROUTING_SCRIPT = path.join(ROOT, 'autostart-current-project.ps1');
const RESTORE_ROUTING_SCRIPT = path.join(ROOT, 'restore-cc-switch.ps1');
const RESTART_CODEX_APP_SCRIPT = path.join(ROOT, 'restart-codex-app.ps1');
const UPSTREAM_MAX_ATTEMPTS = positiveInteger(process.env.UPSTREAM_MAX_ATTEMPTS, 3);
const UPSTREAM_RETRY_BASE_DELAY_MS = positiveInteger(process.env.UPSTREAM_RETRY_BASE_DELAY_MS, 250);
const UPSTREAM_ATTEMPT_TIMEOUT_MS = positiveInteger(process.env.UPSTREAM_ATTEMPT_TIMEOUT_MS, 5 * 60 * 1000);
const UPSTREAM_TOTAL_TIMEOUT_MS = positiveInteger(process.env.UPSTREAM_TOTAL_TIMEOUT_MS, 3 * 60 * 1000);
// Stream immediately by default. Explicit buffered mode can replay incomplete
// attempts safely, but delays all output until a terminal event is received.
const STREAM_RESPONSE_MODE = normalizeStreamResponseMode(process.env.STREAM_RESPONSE_MODE);
const STREAM_MAX_ATTEMPTS = nonNegativeInteger(process.env.STREAM_MAX_ATTEMPTS, STREAM_RESPONSE_MODE === 'buffered' ? 3 : 2);
const STREAM_TOTAL_TIMEOUT_MS = nonNegativeInteger(process.env.STREAM_TOTAL_TIMEOUT_MS, STREAM_RESPONSE_MODE === 'buffered' ? 15 * 60 * 1000 : 0);
const STREAM_IDLE_TIMEOUT_MS = positiveInteger(process.env.STREAM_IDLE_TIMEOUT_MS, 5 * 60 * 1000);
const STREAM_KEEPALIVE_INTERVAL_MS = positiveInteger(process.env.STREAM_KEEPALIVE_INTERVAL_MS, 10000);
const STREAM_BUFFER_LIMIT_BYTES = positiveInteger(process.env.STREAM_BUFFER_LIMIT_BYTES, 16 * 1024 * 1024);
const MAX_BUFFERED_STREAMS = positiveInteger(process.env.MAX_BUFFERED_STREAMS, 16);
const STREAM_QUEUE_TIMEOUT_MS = positiveInteger(process.env.STREAM_QUEUE_TIMEOUT_MS, 2 * 60 * 1000);
const MAX_REQUEST_BODY_BYTES = positiveInteger(process.env.MAX_REQUEST_BODY_BYTES, 64 * 1024 * 1024);
const MAX_CONFIG_BODY_BYTES = positiveInteger(process.env.MAX_CONFIG_BODY_BYTES, 1024 * 1024);
const REQUEST_BODY_IDLE_TIMEOUT_MS = positiveInteger(process.env.REQUEST_BODY_IDLE_TIMEOUT_MS, 120_000);
const MAX_INFLIGHT_BODY_BYTES = positiveInteger(process.env.MAX_INFLIGHT_BODY_BYTES, 128 * 1024 * 1024);
const STORE_CACHE_CHECK_INTERVAL_MS = positiveInteger(process.env.STORE_CACHE_CHECK_INTERVAL_MS, 1000);
const BALANCE_TIMEOUT_MS = positiveInteger(process.env.BALANCE_TIMEOUT_MS, 8000);
const BALANCE_CACHE_TTL_MS = positiveInteger(process.env.BALANCE_CACHE_TTL_MS, 5 * 60 * 1000);
const BALANCE_ERROR_CACHE_TTL_MS = positiveInteger(process.env.BALANCE_ERROR_CACHE_TTL_MS, 30 * 1000);
const BALANCE_CONCURRENCY = positiveInteger(process.env.BALANCE_CONCURRENCY, 4);
const BALANCE_PATH = String(process.env.BALANCE_PATH || '/v1/usage').trim() || '/v1/usage';
// 自动回退候选：/v1/usage（老格式，多数中转）解析不到时，再试 New API 的订阅接口。
const BALANCE_FALLBACK_PATHS = ['/v1/dashboard/billing/subscription'];
// New API / one-api 的剩余额度需要「总额度 - 已用量」两个接口相减；此处记录配套的 usage 接口。
const BALANCE_USAGE_PATH = String(process.env.BALANCE_USAGE_PATH || '/v1/dashboard/billing/usage').trim() || '/v1/dashboard/billing/usage';
const BALANCE_RESPONSE_LIMIT_BYTES = positiveInteger(process.env.BALANCE_RESPONSE_LIMIT_BYTES, 1024 * 1024);
const UPSTREAM_ERROR_RESPONSE_LIMIT_BYTES = positiveInteger(process.env.UPSTREAM_ERROR_RESPONSE_LIMIT_BYTES, 256 * 1024);
const ERROR_LOG_THROTTLE_MS = positiveInteger(process.env.ERROR_LOG_THROTTLE_MS, 15000);
const DEBUG_UPSTREAM_ERRORS = process.env.DEBUG_UPSTREAM_ERRORS === '1';
const ADMIN_TOKEN = String(process.env.HOT_SWITCH_ADMIN_TOKEN || '').trim();
const PROXY_TOKEN = String(process.env.HOT_SWITCH_PROXY_TOKEN || '').trim();
const PRIMARY_KEY_PROBE_INTERVAL_MS = positiveInteger(
  process.env.PRIMARY_KEY_PROBE_INTERVAL_MS || process.env.PRIMARY_PROBE_INTERVAL_MS,
  60_000,
);
const PRIMARY_KEY_PROBE_MAX_INTERVAL_MS = positiveInteger(
  process.env.PRIMARY_KEY_PROBE_MAX_INTERVAL_MS,
  15 * 60_000,
);
const PRIMARY_KEY_PROBE_PATH = String(process.env.PRIMARY_KEY_PROBE_PATH || '/models').trim() || '/models';

fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(CONFIG_FILE)) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ activeId: null, configs: [] }, null, 2));
}

// 以绝对路径定位 System32 下的工具，避免服务进程 PATH 缺 System32 时找不到。
function system32Exe(name) {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const abs = path.join(root, 'System32', name);
  return fs.existsSync(abs) ? abs : name; // 兜底仍回退到 PATH 查找
}
// 读取当前用户 SID：优先 whoami.exe，失败再用 PowerShell，成功后缓存避免重复创建子进程。
let cachedUserSid;
function currentUserSid() {
  if (cachedUserSid) return cachedUserSid;
  const whoami = spawnSync(system32Exe('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  let sid = String(whoami.stdout || '').match(/S-\d-\d+(?:-\d+)+/i)?.[0];
  if (sid) {
    cachedUserSid = sid;
    return sid;
  }
  const ps = spawnSync(system32Exe('WindowsPowerShell\\v1.0\\powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command',
    '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  ], { encoding: 'utf8', windowsHide: true });
  sid = String(ps.stdout || '').match(/S-\d-\d+(?:-\d+)+/i)?.[0];
  if (sid) cachedUserSid = sid;
  return sid || null;
}
function protectConfigFile(filePath) {
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o600);
    return;
  }
  const sid = currentUserSid();
  if (!sid) throw new Error('无法确定配置文件 ACL 的当前用户 SID');
  const result = spawnSync(system32Exe('icacls.exe'), [filePath, '/inheritance:r', '/grant:r', `*${sid}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F'], {
    encoding: 'utf8', windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`配置文件 ACL 加固失败: ${String(result.stderr || result.stdout || '').trim() || `exit ${result.status}`}`);
}

if (require.main === module) try { protectConfigFile(CONFIG_FILE); } catch (error) {
  // Startup remains compatible with non-Windows/dev fixtures; the explicit
  // PowerShell hardening command is still the authoritative repair path.
  if (process.platform === 'win32') console.error(`配置文件 ACL 检查失败: ${error.message}`);
}

let storeCache = null;
let storeCacheMtimeMs = 0;
let storeCacheCheckedAt = 0;
let indexCache = null;
let indexCacheMtimeMs = 0;
let indexCacheCheckedAt = 0;
const runtime = {
  startedAt: Date.now(),
  activeRequests: 0,
  activeProxyRequests: 0,
  activeBufferedStreams: 0,
  bufferedStreamWaiters: 0,
  retries: 0,
  upstreamFailures: 0,
  lastUpstreamFailureAt: null,
  lastUpstreamFailure: null,
  routingSwitching: false,
  draining: false,
  drainStartedAt: null,
};
let routingSwitchPromise = null;
const errorLogState = new Map();
// Only the actual service writes persistent metadata; imported test fixtures do not.
const diagnosticLog = require.main === module
  ? createDiagnosticLog({ filePath: path.join(DATA_DIR, 'stream-diagnostics.jsonl') })
  : null;
runtime.downstreamDisconnects = 0;
runtime.localTimeouts = 0;
runtime.localStreamErrors = 0;
runtime.unknownStreamErrors = 0;
const keyFailoverState = new Map();
const balanceCache = new Map();
const discoveredRouteModels = new Map();
const ROUTE_MODELS_CACHE_MS = 10 * 60 * 1000;
const balanceInflight = new Map();
const balanceSlotWaiters = [];
let activeBalanceFetches = 0;
const bufferedStreamSlotWaiters = [];
const bodyReservations = new WeakMap();
let inflightBodyBytes = 0;

function acquireBufferedStreamSlot(signal, timeoutMs) {
  if (runtime.activeBufferedStreams < MAX_BUFFERED_STREAMS) {
    runtime.activeBufferedStreams += 1;
    return Promise.resolve(true);
  }
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const waiter = { settled: false };
    const finish = acquired => {
      if (waiter.settled) return false;
      waiter.settled = true;
      clearTimeout(waiter.timer);
      signal?.removeEventListener('abort', waiter.onAbort);
      const index = bufferedStreamSlotWaiters.indexOf(waiter);
      if (index >= 0) bufferedStreamSlotWaiters.splice(index, 1);
      runtime.bufferedStreamWaiters = Math.max(0, runtime.bufferedStreamWaiters - 1);
      resolve(acquired);
      return true;
    };
    waiter.grant = () => {
      if (waiter.settled) return false;
      runtime.activeBufferedStreams += 1;
      return finish(true);
    };
    waiter.onAbort = () => finish(false);
    waiter.timer = timeoutMs > 0
      ? setTimeout(() => finish(false), Math.max(1, timeoutMs))
      : null;
    waiter.timer?.unref?.();
    signal?.addEventListener('abort', waiter.onAbort, { once: true });
    bufferedStreamSlotWaiters.push(waiter);
    runtime.bufferedStreamWaiters += 1;
  });
}

function releaseBufferedStreamSlot() {
  runtime.activeBufferedStreams = Math.max(0, runtime.activeBufferedStreams - 1);
  while (bufferedStreamSlotWaiters.length) {
    const waiter = bufferedStreamSlotWaiters.shift();
    if (waiter.grant()) break;
  }
}

const CLAUDE_ROUTES_FILE = process.env.CLAUDE_ROUTES_FILE || path.join(DATA_DIR, 'claude-routes.json');
const CLAUDE_COCKPIT_DIR = process.env.CLAUDE_COCKPIT_DIR || claudeRoutes.defaultCockpitDir();
const writeClaudeConfig = createAtomicConfigWriter({
  filePath: CLAUDE_ROUTES_FILE,
  ...(require.main !== module ? { protect: async () => {} } : {}),
});
const claudeStore = claudeRoutes.createClaudeStore(CLAUDE_ROUTES_FILE, {
  protect: filePath => { if (require.main === module) protectConfigFile(filePath); },
  writeAsync: writeClaudeConfig,
  cacheTtlMs: STORE_CACHE_CHECK_INTERVAL_MS,
});

function readStore(force = false) {
  const now = Date.now();
  if (!force && storeCache && now - storeCacheCheckedAt < STORE_CACHE_CHECK_INTERVAL_MS) return storeCache;
  const mtimeMs = fs.statSync(CONFIG_FILE).mtimeMs;
  storeCacheCheckedAt = now;
  if (storeCache && storeCacheMtimeMs === mtimeMs) return storeCache;
  storeCache = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  storeCacheMtimeMs = mtimeMs;
  return storeCache;
}
const writeConfig = createAtomicConfigWriter({
  filePath: CONFIG_FILE,
  ...(require.main !== module ? { protect: async () => {} } : {}),
});
let storeMutationQueue = Promise.resolve();
function mutateStore(transform) {
  const pending = storeMutationQueue.then(async () => {
    // Clone only after acquiring the queue, so concurrent updates never start
    // from a stale snapshot and readers see the old route until commit succeeds.
    const before = JSON.stringify(readStore(true));
    const store = JSON.parse(before);
    const result = transform(store);
    if (JSON.stringify(store) !== before) {
      await writeConfig(store);
      storeCache = null;
      storeCacheMtimeMs = 0;
      storeCacheCheckedAt = 0;
      readStore(true);
    }
    return { store, result };
  });
  storeMutationQueue = pending.catch(() => {});
  return pending;
}

const staticFileCache = new Map();
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'SAMEORIGIN',
};

function readCachedAsset(filePath) {
  const now = Date.now();
  const existing = staticFileCache.get(filePath);
  if (existing && now - existing.checkedAt < STORE_CACHE_CHECK_INTERVAL_MS) return existing;
  const stat = fs.statSync(filePath);
  if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
    existing.checkedAt = now;
    return existing;
  }
  const body = fs.readFileSync(filePath);
  const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
  const entry = { body, mtimeMs: stat.mtimeMs, size: stat.size, etag, checkedAt: now };
  staticFileCache.set(filePath, entry);
  return entry;
}

function readIndex() {
  return readCachedAsset(INDEX_FILE).body;
}

function serveStaticAsset(req, res, filePath, contentType, cacheControl) {
  const asset = readCachedAsset(filePath);
  if (cacheControl !== 'no-store' && req.headers?.['if-none-match'] === asset.etag) {
    res.writeHead(304, { ...SECURITY_HEADERS, etag: asset.etag, 'cache-control': cacheControl });
    res.end();
    return;
  }
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': asset.body.length,
    'cache-control': cacheControl,
    ...(cacheControl !== 'no-store' ? { etag: asset.etag } : {}),
  });
  res.end(asset.body);
}

function sendJson(res, status, value) {
  if (res.destroyed || res.writableEnded) return false;
  if (res.headersSent) {
    res.destroy?.();
    return false;
  }
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
  return true;
}
function adminAuthorized(req) {
  if (!ADMIN_TOKEN) return true;
  const supplied = Array.isArray(req.headers?.['x-hot-switch-admin-token'])
    ? req.headers['x-hot-switch-admin-token'][0]
    : req.headers?.['x-hot-switch-admin-token'];
  if (typeof supplied !== 'string') return false;
  const expectedBytes = Buffer.from(ADMIN_TOKEN);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && nodeCrypto.timingSafeEqual(expectedBytes, suppliedBytes);
}
function constantTimeTokenEqual(expected, supplied) {
  if (!expected || typeof supplied !== 'string') return false;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && nodeCrypto.timingSafeEqual(expectedBytes, suppliedBytes);
}
function firstHeader(req, name) {
  const value = req.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}
function proxyAuthorized(req) {
  if (!PROXY_TOKEN) return true;
  const explicit = firstHeader(req, 'x-hot-switch-proxy-token');
  if (constantTimeTokenEqual(PROXY_TOKEN, explicit)) return true;
  const authorization = firstHeader(req, 'authorization');
  const match = typeof authorization === 'string' && authorization.match(/^Bearer\s+(.+)$/i);
  // Accept Authorization only when it exactly matches the separately configured
  // local proxy token. An upstream provider key is never treated as local auth.
  return Boolean(match && constantTimeTokenEqual(PROXY_TOKEN, match[1].trim()));
}
function isLoopbackHost(host) {
  const normalized = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}
function validateStartupSecurity(host = HOST, adminToken = ADMIN_TOKEN, proxyToken = PROXY_TOKEN) {
  if (isLoopbackHost(host)) return true;
  const missing = [];
  if (!adminToken) missing.push('HOT_SWITCH_ADMIN_TOKEN');
  if (!proxyToken) missing.push('HOT_SWITCH_PROXY_TOKEN');
  if (missing.length) throw new Error(`拒绝监听非回环地址 ${host}：必须设置 ${missing.join(' 和 ')}`);
  return true;
}
function hostNameFromHeader(value) {
  try { return new URL(`http://${value}`).hostname.toLowerCase(); } catch { return ''; }
}
function managementRequestTrusted(req) {
  const hostHeader = firstHeader(req, 'host');
  const requestHost = hostNameFromHeader(hostHeader);
  const configuredHost = String(HOST).trim().toLowerCase().replace(/^\[|\]$/g, '');
  const wildcardBind = configuredHost === '0.0.0.0' || configuredHost === '::';
  if (!requestHost || !(isLoopbackHost(requestHost) || requestHost === configuredHost || (wildcardBind && net.isIP(requestHost)))) return false;
  const fetchSite = String(firstHeader(req, 'sec-fetch-site') || '').toLowerCase();
  if (fetchSite === 'cross-site') return false;
  const origin = firstHeader(req, 'origin');
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    return ['http:', 'https:'].includes(parsed.protocol)
      && parsed.host.toLowerCase() === String(hostHeader).toLowerCase();
  } catch {
    return false;
  }
}
function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function nonNegativeInteger(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}
function normalizeStreamResponseMode(value) {
  return String(value).toLowerCase() === 'buffered' ? 'buffered' : 'passthrough';
}
function configKeys(config) {
  return {
    primaryApiKey: String(config?.apiKey || config?.primaryApiKey || '').trim(),
    fallbackApiKey: String(config?.fallbackApiKey || '').trim(),
  };
}
function configKeyFingerprint(config) {
  const keys = configKeys(config);
  return nodeCrypto.createHash('sha256')
    .update(`${config?.baseUrl || ''}\0${keys.primaryApiKey}\0${keys.fallbackApiKey}`)
    .digest('hex');
}
function balanceConfigFingerprint(config) {
  const keys = configKeys(config);
  return nodeCrypto.createHash('sha256')
    .update(`${config?.baseUrl || ''}\0${config?.balancePath || ''}\0${config?.allowCrossOriginBalance === true}\0${keys.primaryApiKey}\0${keys.fallbackApiKey}\0${config?.accountToken || ''}\0${config?.accountUserId || ''}`)
    .digest('hex');
}
function acquireBalanceSlot(signal) {
  if (activeBalanceFetches < BALANCE_CONCURRENCY) {
    activeBalanceFetches += 1;
    return Promise.resolve(() => releaseBalanceSlot());
  }
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('余额查询已取消'));
  return new Promise((resolve, reject) => {
    const waiter = { settled: false };
    const finish = (release, error) => {
      if (waiter.settled) return;
      waiter.settled = true;
      signal?.removeEventListener('abort', waiter.onAbort);
      const index = balanceSlotWaiters.indexOf(waiter);
      if (index >= 0) balanceSlotWaiters.splice(index, 1);
      if (error) reject(error); else resolve(release);
    };
    waiter.grant = () => {
      if (waiter.settled) return false;
      activeBalanceFetches += 1;
      finish(() => releaseBalanceSlot());
      return true;
    };
    waiter.onAbort = () => finish(null, signal.reason || new Error('余额查询已取消'));
    signal?.addEventListener('abort', waiter.onAbort, { once: true });
    balanceSlotWaiters.push(waiter);
  });
}
function releaseBalanceSlot() {
  activeBalanceFetches = Math.max(0, activeBalanceFetches - 1);
  while (balanceSlotWaiters.length) {
    const waiter = balanceSlotWaiters.shift();
    if (waiter.grant()) break;
  }
}
async function withBalanceSlot(signal, task) {
  const release = await acquireBalanceSlot(signal);
  try { return await task(); } finally { release(); }
}
function getKeyFailoverState(config) {
  const fingerprint = configKeyFingerprint(config);
  const current = keyFailoverState.get(config.id);
  if (current && current.fingerprint === fingerprint) return current;
  const state = {
    fingerprint,
    mode: 'primary',
    nextProbeAt: 0,
    probeInFlight: false,
    failureCount: 0,
    lastFailureAt: null,
    lastFailure: null,
  };
  keyFailoverState.set(config.id, state);
  return state;
}
function resetKeyFailoverState(id) {
  if (id) keyFailoverState.delete(id);
  else keyFailoverState.clear();
}
function isPrimaryFailureStatus(status) {
  // Key failover is for credentials/quota, not provider/network health.
  return [401, 403, 429].includes(status);
}
function probeBackoffMs(state, intervalMs) {
  return Math.min(PRIMARY_KEY_PROBE_MAX_INTERVAL_MS, intervalMs * (2 ** Math.max(0, state.failureCount - 1)));
}
function markPrimaryFailure(config, reason, intervalMs = PRIMARY_KEY_PROBE_INTERVAL_MS) {
  const { fallbackApiKey } = configKeys(config);
  const state = getKeyFailoverState(config);
  state.failureCount += 1;
  state.lastFailureAt = Date.now();
  state.lastFailure = String(reason || 'primary key failure').slice(0, 240);
  state.probeInFlight = false;
  state.nextProbeAt = Date.now() + probeBackoffMs(state, intervalMs);
  if (fallbackApiKey) state.mode = 'fallback';
  return state;
}
function markPrimaryHealthy(config) {
  const state = getKeyFailoverState(config);
  state.mode = 'primary';
  state.nextProbeAt = 0;
  state.probeInFlight = false;
  state.failureCount = 0;
  state.lastFailureAt = null;
  state.lastFailure = null;
  return state;
}
function finishPrimaryProbeInconclusive(config, intervalMs = PRIMARY_KEY_PROBE_INTERVAL_MS) {
  const state = getKeyFailoverState(config);
  state.mode = 'fallback';
  state.probeInFlight = false;
  state.nextProbeAt = Date.now() + intervalMs;
  return state;
}
function selectKeyAttempt(config, { allowProbe = false } = {}) {
  const keys = configKeys(config);
  const state = getKeyFailoverState(config);
  if (!keys.fallbackApiKey || state.mode === 'primary') {
    return { role: 'primary', apiKey: keys.primaryApiKey, state };
  }
  if (allowProbe && !state.probeInFlight && Date.now() >= state.nextProbeAt) {
    state.probeInFlight = true;
    return { role: 'probe', apiKey: keys.primaryApiKey, state };
  }
  return { role: 'fallback', apiKey: keys.fallbackApiKey, state };
}
function keyPreview(value) {
  const key = String(value || '');
  if (!key) return '';
  if (key.length <= 10) return `${key.slice(0, 2)}••••${key.slice(-2)}`;
  return `${key.slice(0, 5)}••••${key.slice(-4)}`;
}
// 生成端点共用：把前端的可选参数（模型/智商档位/超时/重试）归一成 generateContent 的 options。
function generateOptions(input, req) {
  const num = value => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : undefined);
  const controller = new AbortController();
  const onClose = () => { if (!req.complete) controller.abort(); };
  req.once?.('aborted', onClose);
  return {
    signal: controller.signal,
    maxTokens: num(input.maxTokens),
    reasoningEffort: normalizeReasoningEffort(input.reasoningEffort),
    totalTimeoutMs: num(input.totalTimeoutMs),
    idleTimeoutMs: num(input.idleTimeoutMs),
    retries: Number.isInteger(input.retries) ? Math.max(0, Math.min(3, input.retries)) : undefined,
  };
}
function publicConfig(c) {
  const apiKey = String(c.apiKey || c.primaryApiKey || '');
  const fallbackApiKey = String(c.fallbackApiKey || '');
  const accountToken = String(c.accountToken || '');
  // accountToken 是机密，绝不原样返回前端：剥离后只给预览与存在标志。
  const { apiKey: _apiKey, primaryApiKey: _primaryApiKey, fallbackApiKey: _fallbackApiKey, accountToken: _accountToken, ...safe } = c;
  return {
    ...safe,
    baseUrl: publicUrl(c.baseUrl),
    officialUrl: normalizeOfficialUrl(c.officialUrl, c.baseUrl),
    balancePath: publicBalancePath(normalizeBalancePath(c.balancePath, BALANCE_PATH)),
    keyPreview: keyPreview(apiKey),
    fallbackKeyPreview: keyPreview(fallbackApiKey),
    hasFallbackKey: Boolean(fallbackApiKey),
    hasAccountToken: Boolean(accountToken),
    accountTokenPreview: keyPreview(accountToken),
    accountUserId: c.accountUserId || '',
  };
}
function healthConfig(c) {
  return c ? { id: c.id, name: c.name, baseUrl: publicUrl(c.baseUrl) } : null;
}
function publicRuntime(excludeCurrentRequest = false) {
  return {
    diagnosticsVersion: 3,
    processPid: process.pid,
    processStartedAt: PROCESS_STARTED_AT,
    diagnosticLog: diagnosticLog ? { enabled: true, ...diagnosticLog.status() } : { enabled: false },
    downstreamDisconnects: runtime.downstreamDisconnects,
    localTimeouts: runtime.localTimeouts,
    localStreamErrors: runtime.localStreamErrors,
    unknownStreamErrors: runtime.unknownStreamErrors,
    uptimeSeconds: Math.floor((Date.now() - runtime.startedAt) / 1000),
    activeRequests: Math.max(0, runtime.activeRequests - (excludeCurrentRequest ? 1 : 0)),
    activeProxyRequests: runtime.activeProxyRequests,
    activeBufferedStreams: runtime.activeBufferedStreams,
    bufferedStreamWaiters: runtime.bufferedStreamWaiters,
    maxBufferedStreams: MAX_BUFFERED_STREAMS,
    streamQueueTimeoutMs: STREAM_QUEUE_TIMEOUT_MS,
    activeBalanceFetches,
    balanceWaiters: balanceSlotWaiters.length,
    retries: runtime.retries,
    upstreamFailures: runtime.upstreamFailures,
    lastUpstreamFailureAt: runtime.lastUpstreamFailureAt,
    lastUpstreamFailure: runtime.lastUpstreamFailure,
    routingSwitching: runtime.routingSwitching,
    draining: runtime.draining,
    drainStartedAt: runtime.drainStartedAt,
    streamResponseMode: STREAM_RESPONSE_MODE,
    upstreamProxyMode: process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy ? 'proxy' : 'direct',
    maxAttempts: UPSTREAM_MAX_ATTEMPTS,
    streamMaxAttempts: STREAM_MAX_ATTEMPTS,
    streamTotalTimeoutMs: STREAM_TOTAL_TIMEOUT_MS,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    streamRetryUnlimited: STREAM_MAX_ATTEMPTS === 0 && STREAM_TOTAL_TIMEOUT_MS === 0,
    balancePath: publicBalancePath(BALANCE_PATH),
    balanceTimeoutMs: BALANCE_TIMEOUT_MS,
    balanceConcurrency: BALANCE_CONCURRENCY,
    balanceResponseLimitBytes: BALANCE_RESPONSE_LIMIT_BYTES,
    upstreamErrorResponseLimitBytes: UPSTREAM_ERROR_RESPONSE_LIMIT_BYTES,
    keyFailover: Array.from(keyFailoverState.entries()).map(([id, state]) => ({
      id,
      mode: state.mode,
      nextProbeAt: state.nextProbeAt || null,
      probeInFlight: Boolean(state.probeInFlight),
      failureCount: state.failureCount,
      lastFailureAt: state.lastFailureAt ? new Date(state.lastFailureAt).toISOString() : null,
      lastFailure: state.lastFailure || null,
    })),
  };
}

function runPowerShellScript(scriptPath, args) {
  if (routingSwitchPromise) return routingSwitchPromise;
  routingSwitchPromise = new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('网页接入本项目目前只支持 Windows 启动器'));
      return;
    }
    if (!fs.existsSync(scriptPath)) {
      reject(new Error('找不到本项目切回脚本'));
      return;
    }
    const powershell = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    runtime.routingSwitching = true;
    const child = require('child_process').spawn(powershell, [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args,
    ], { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let errorOutput = '';
    child.stderr.on('data', chunk => { errorOutput = (errorOutput + String(chunk)).slice(-2000); });
    child.on('error', error => reject(error));
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`切回本项目失败（PowerShell ${code ?? 'unknown'}）${errorOutput.trim() ? `：${errorOutput.trim().split(/\r?\n/).at(-1)}` : ''}`));
    });
  }).finally(() => {
    runtime.routingSwitching = false;
    routingSwitchPromise = null;
  });
  return routingSwitchPromise;
}

function switchCodexToLocal() {
  const promise = typeof codexOnboardHooks.switchToLocal === 'function'
    ? Promise.resolve(codexOnboardHooks.switchToLocal())
    : runPowerShellScript(LOCAL_ROUTING_SCRIPT, ['-Port', String(PORT), '-ConfigureOnly']);
  return promise.finally(() => invalidateRoutingCache());
}

function restoreCodexToCcSwitch() {
  return runPowerShellScript(RESTORE_ROUTING_SCRIPT, []).finally(() => invalidateRoutingCache());
}

let appRestartPromise = null;
const codexOnboardHooks = {
  switchToLocal: null,
  restartApp: null,
  codexHome: null,
};
function setCodexOnboardHooks(next = {}) {
  codexOnboardHooks.switchToLocal = typeof next.switchToLocal === 'function' ? next.switchToLocal : null;
  codexOnboardHooks.restartApp = typeof next.restartApp === 'function' ? next.restartApp : null;
  codexOnboardHooks.codexHome = typeof next.codexHome === 'string' && next.codexHome ? next.codexHome : null;
}
function restartCodexDesktopApp({ onlyIfRunning = false } = {}) {
  if (typeof codexOnboardHooks.restartApp === 'function') {
    return Promise.resolve(codexOnboardHooks.restartApp({ onlyIfRunning }));
  }
  if (appRestartPromise) return appRestartPromise;
  appRestartPromise = new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('自动重启 ChatGPT 窗体目前只支持 Windows'));
      return;
    }
    if (!fs.existsSync(RESTART_CODEX_APP_SCRIPT)) {
      reject(new Error('找不到 ChatGPT 窗体重启脚本'));
      return;
    }
    const powershell = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RESTART_CODEX_APP_SCRIPT];
    if (onlyIfRunning) args.push('-OnlyIfRunning');
    const child = require('child_process').spawn(powershell, args, {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout = (stdout + String(chunk)).slice(-4096); });
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
    child.on('error', error => reject(error));
    child.on('close', code => {
      if (code !== 0) {
        const detail = stderr.trim() ? `：${stderr.trim().split(/\r?\n/).at(-1)}` : '';
        reject(new Error(`重启 ChatGPT 窗体失败（PowerShell ${code ?? 'unknown'}）${detail}`));
        return;
      }
      const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) || '';
      try {
        resolve(JSON.parse(lastLine));
      } catch {
        resolve({ ok: true, message: lastLine || '已执行重启指令' });
      }
    });
  }).finally(() => {
    appRestartPromise = null;
  });
  return appRestartPromise;
}
class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
function releaseBodyReservation(body) {
  if (!body) return;
  const reserved = bodyReservations.get(body) || 0;
  if (!reserved) return;
  bodyReservations.delete(body);
  inflightBodyBytes = Math.max(0, inflightBodyBytes - reserved);
}
async function readRequestBody(req, limit = MAX_REQUEST_BODY_BYTES, { retain = false } = {}) {
  const declaredLength = Number(req.headers?.['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    req.resume?.();
    throw new HttpError(413, `请求体超过 ${limit} 字节限制`);
  }
  const chunks = [];
  let size = 0;
  let reserved = 0;
  let timedOut = false;
  const onTimeout = () => {
    timedOut = true;
    req.destroy?.();
  };
  req.setTimeout?.(REQUEST_BODY_IDLE_TIMEOUT_MS, onTimeout);
  try {
    for await (const chunk of req) {
      const buffer = Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        req.resume?.();
        throw new HttpError(413, `请求体超过 ${limit} 字节限制`);
      }
      if (inflightBodyBytes + buffer.length > MAX_INFLIGHT_BODY_BYTES) {
        req.resume?.();
        throw new HttpError(503, '当前并发请求体占用过高，请稍后重试');
      }
      inflightBodyBytes += buffer.length;
      reserved += buffer.length;
      chunks.push(buffer);
    }
  } catch (error) {
    inflightBodyBytes = Math.max(0, inflightBodyBytes - reserved);
    if (timedOut) throw new HttpError(408, `请求体接收超过 ${REQUEST_BODY_IDLE_TIMEOUT_MS}ms 无数据`);
    throw error;
  } finally {
    req.setTimeout?.(0);
  }
  const body = chunks.length ? Buffer.concat(chunks, size) : undefined;
  if (retain && body) bodyReservations.set(body, reserved);
  else inflightBodyBytes = Math.max(0, inflightBodyBytes - reserved);
  return body;
}
async function bodyJson(req, limit = MAX_CONFIG_BODY_BYTES) {
  const body = await readRequestBody(req, limit);
  if (!body?.length) return {};
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是有效 JSON');
  }
}
function normalizeBaseUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('URL 只允许 http/https');
  if (url.username || url.password) throw new Error('URL 不允许包含用户名或密码');
  if (url.hash) throw new Error('URL 不允许包含片段（#）');
  return url.toString().replace(/\/$/, '');
}
function publicUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}
function publicBalancePath(value) {
  const normalized = String(value || '');
  return /^https?:\/\//i.test(normalized) ? publicUrl(normalized) : normalized.split('#', 1)[0].split('?', 1)[0];
}
function normalizeOfficialUrl(value, baseUrl) {
  const explicit = String(value || '').trim();
  const candidate = explicit || String(baseUrl || '').trim();
  try {
    const url = new URL(candidate);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    // API bases are commonly hosted below /v1 (or another API path). When
    // the user did not provide a dedicated portal URL, open the origin.
    const pathname = explicit ? url.pathname.replace(/\/$/, '') : '';
    return url.origin + (pathname === '/' ? '' : pathname);
  } catch {
    return '';
  }
}
function normalizeBalancePath(value, fallback = BALANCE_PATH) {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  if (/^https?:\/\//i.test(raw)) return raw;
  return raw.startsWith('/') ? raw : `/${raw}`;
}
function balanceTargetUrl(config, balancePath) {
  const target = /^https?:\/\//i.test(balancePath) ? new URL(balancePath) : new URL(targetUrl(config.baseUrl, balancePath));
  const base = new URL(config.baseUrl);
  if (target.username || target.password || target.hash) throw new Error('余额 URL 不允许包含用户名、密码或片段');
  if (target.origin !== base.origin && config.allowCrossOriginBalance !== true) {
    throw new Error('跨源余额接口默认禁用；确认可信后请启用 allowCrossOriginBalance');
  }
  return target.toString();
}
async function readResponseText(response, limitBytes) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limitBytes) {
    await cancelResponseBody(response);
    throw new Error(`上游响应超过 ${limitBytes} 字节限制`);
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > limitBytes) throw new Error(`上游响应超过 ${limitBytes} 字节限制`);
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      size += chunk.length;
      if (size > limitBytes) {
        try { await reader.cancel('response body limit exceeded'); } catch {}
        throw new Error(`上游响应超过 ${limitBytes} 字节限制`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, size).toString('utf8');
}
function inferredBalanceUnit(balancePath, url) {
  return /\/usage\/token(?:\/|$)/i.test(String(balancePath || '') + ' ' + String(url || '')) ? 'TOKENS' : '';
}
function firstObjectValue(objects, keys) {
  for (const object of objects) {
    if (!object || typeof object !== 'object' || Array.isArray(object)) continue;
    for (const key of keys) {
      if (!Object.hasOwn(object, key)) continue;
      const value = object[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
    }
  }
  return null;
}
function parseBalancePayload(payload) {
  const objects = [
    payload,
    payload?.data,
    payload?.user,
    payload?.account,
    payload?.usage,
    payload?.data?.user,
    payload?.data?.account,
  ];
  // 优先取「剩余额度」类字段；取不到再退回「总额度」类字段（New API 订阅接口
  // 只给 hard_limit_usd 总额度，剩余需另算，用 limitOnly 标记供上层决定是否减 usage）。
  const remaining = firstObjectValue(objects, [
    'balance',
    'remaining',
    'remaining_balance',
    'remainingBalance',
    'total_available',
    'totalAvailable',
    'available_balance',
    'availableBalance',
    'quota',
    'remaining_quota',
    'remainingQuota',
    'credits',
    'credit',
    'amount',
  ]);
  const limit = firstObjectValue(objects, [
    'hard_limit_usd',
    'hardLimitUsd',
    'system_hard_limit_usd',
    'soft_limit_usd',
    'hard_limit',
  ]);
  const balance = remaining !== null ? remaining : limit;
  if (balance === null) return null;
  let currency = '';
  let unit = '';
  for (const object of objects) {
    if (!object || typeof object !== 'object' || Array.isArray(object)) continue;
    if (!currency && typeof object.currency === 'string') currency = object.currency.trim();
    if (!unit && typeof object.unit === 'string') unit = object.unit.trim();
  }
  // New API 订阅/额度接口以美元计价。
  if (!currency && limit !== null && remaining === null) currency = 'USD';
  // limitOnly=true 表示该值是总额度而非剩余，上层应减去已用量。
  const limitOnly = remaining === null && limit !== null;
  return { balance, currency, unit, limitOnly };
}
// 解析 New API /dashboard/billing/usage 返回的已用量（单位：美分 cent）。
function parseUsageAmountUsd(payload) {
  const objects = [payload, payload?.data, payload?.usage, payload?.data?.usage];
  const cents = firstObjectValue(objects, ['total_usage', 'totalUsage', 'usage', 'used']);
  return cents === null ? null : cents / 100;
}
function clearBalanceCache(id) {
  if (id) {
    balanceCache.delete(id);
    const inflight = balanceInflight.get(id);
    inflight?.controller?.abort?.(new Error('线路配置已更新'));
    balanceInflight.delete(id);
  } else {
    balanceCache.clear();
    for (const inflight of balanceInflight.values()) inflight?.controller?.abort?.(new Error('余额缓存已清空'));
    balanceInflight.clear();
  }
}
// 由订阅接口路径推导配套的已用量接口路径（.../subscription -> .../usage）。
function deriveUsagePath(balancePath) {
  const raw = String(balancePath || '');
  if (/subscription/i.test(raw)) return raw.replace(/subscription/i, 'usage');
  if (/\/dashboard\/billing\b/i.test(raw)) return raw.replace(/\/billing.*/i, '/billing/usage');
  return BALANCE_USAGE_PATH;
}
// 查询 New API 已用量（美元）。失败返回 null，让上层退回展示总额度而非报错。
async function fetchUsageAmount(config, balancePath, apiKey, signal, fetchFn) {
  if (!apiKey) return null;
  const usagePath = deriveUsagePath(balancePath);
  let url;
  try { url = balanceTargetUrl(config, usagePath); }
  catch { return null; }
  let response;
  try {
    response = await withBalanceSlot(signal, () => fetchFn(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, 'api-key': apiKey, accept: 'application/json' },
      redirect: 'manual',
      signal,
    }));
  } catch { return null; }
  if (!response.ok) return null;
  let text;
  try { text = await readResponseText(response, BALANCE_RESPONSE_LIMIT_BYTES); }
  catch { return null; }
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { return null; }
  return parseUsageAmountUsd(payload);
}
function redactSecretsInText(value, secrets = []) {
  let text = String(value || '');
  for (const secret of secrets) {
    const clean = String(secret || '').trim();
    if (clean) text = text.split(clean).join('[REDACTED]');
  }
  return text
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ak|rk|pk|key)-[A-Za-z0-9_-]{6,}/gi, '[REDACTED]')
    .replace(/\bnap_[A-Za-z0-9_-]{8,}/gi, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
}

// New API 账户 quota 单位：500000 = 1 美元。
const NEWAPI_QUOTA_PER_USD = 500000;
// 用系统访问令牌(nap_...)读账户真实余额 quota，而非 token 维度额度。
async function fetchAccountQuotaBalance(config, signal, fetchFn) {
  const token = String(config.accountToken || '').trim();
  const selfPath = '/api/user/self';
  let url;
  try { url = balanceTargetUrl(config, selfPath); }
  catch (error) { return { status: 'error', error: redactSecretsInText(error.message, [token]), path: selfPath }; }
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
  if (config.accountUserId) headers['new-api-user'] = String(config.accountUserId);
  let response;
  try {
    response = await withBalanceSlot(signal, () => fetchFn(url, { method: 'GET', headers, redirect: 'manual', signal }));
  } catch (error) { return { status: 'error', error: redactSecretsInText(error?.message || error, [token]).slice(0, 240), path: selfPath }; }
  let text;
  try { text = await readResponseText(response, BALANCE_RESPONSE_LIMIT_BYTES); }
  catch (error) { return { status: 'error', error: redactSecretsInText(error.message, [token]), path: selfPath }; }
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) {
    return { status: 'error', error: redactSecretsInText(payload?.message || payload?.error?.message || `HTTP ${response.status}`, [token]).slice(0, 240), path: selfPath };
  }
  const quota = Number(payload?.data?.quota);
  if (!Number.isFinite(quota)) return { status: 'error', error: '账户接口未返回 quota', path: selfPath };
  const usd = Math.round((quota / NEWAPI_QUOTA_PER_USD) * 1e6) / 1e6;
  return { status: 'ok', balance: usd, currency: 'USD', unit: null, path: selfPath };
}
// 在单个余额路径上尝试（遍历主/备 key）。返回 {ok:true, value} 或
// {ok:false, error, authError}；authError 表示鉴权失败，换路径也无意义。
async function attemptBalanceAtPath(config, balancePath, candidates, controller, fetchFn) {
  let url;
  try { url = balanceTargetUrl(config, balancePath); }
  catch (error) { return { ok: false, error: error.message, authError: false }; }
  let lastError = '余额接口不可用';
  let authError = false;
  for (const candidate of candidates) {
    if (!candidate.apiKey) continue;
    let response;
    try {
      response = await withBalanceSlot(controller.signal, () => fetchFn(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${candidate.apiKey}`, 'api-key': candidate.apiKey, accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
      }));
    } catch (error) { return { ok: false, error: String(error?.message || error).slice(0, 240), authError: false }; }
    let text;
    try { text = await readResponseText(response, BALANCE_RESPONSE_LIMIT_BYTES); }
    catch (error) { return { ok: false, error: error.message, authError: false }; }
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch {}
    if (response.ok) {
      const parsed = parseBalancePayload(payload);
      if (parsed) {
        let balance = parsed.balance;
        if (parsed.limitOnly) {
          const used = await fetchUsageAmount(config, balancePath, candidate.apiKey, controller.signal, fetchFn);
          if (used !== null) balance = Math.round((parsed.balance - used) * 1e6) / 1e6;
        }
        return { ok: true, value: {
          balance,
          currency: parsed.currency || null,
          unit: parsed.unit || inferredBalanceUnit(balancePath, url) || null,
          path: balancePath,
          keyRole: candidate.role,
        } };
      }
      lastError = '上游未返回可识别余额';
      break;
    }
    const secretList = candidates.map(item => item.apiKey).filter(Boolean);
    lastError = redactSecretsInText(payload?.error?.message || payload?.message || `HTTP ${response.status}`, secretList).slice(0, 240);
    if ([401, 403].includes(response.status)) authError = true;
    // 备用 key 仅在主 key 被拒(401/403)时值得再试；普通 404/5xx 不重复请求。
    if (candidate.role !== 'primary' || ![401, 403].includes(response.status)) break;
  }
  return { ok: false, error: redactSecretsInText(lastError, candidates.map(item => item.apiKey)), authError };
}
async function fetchConfigBalance(config, { force = false, fetchFn = fetch } = {}) {
  const id = String(config?.id || '');
  if (!id) return { id: '', status: 'error', error: '配置缺少 id' };
  const fingerprint = balanceConfigFingerprint(config);
  const now = Date.now();
  const cached = balanceCache.get(id);
  if (!force && cached?.fingerprint === fingerprint && cached.expiresAt > now) return cached.value;
  const existing = balanceInflight.get(id);
  if (existing?.fingerprint === fingerprint) return existing.promise;
  if (existing) {
    existing.controller.abort(new Error('线路配置已更新'));
    balanceInflight.delete(id);
  }

  const controller = new AbortController();
  const entry = { fingerprint, controller, promise: null };
  const task = (async () => {
    const timer = setTimeout(() => controller.abort(new Error('余额查询超时')), BALANCE_TIMEOUT_MS);
    timer.unref?.();
    // 配了账户令牌(New API 系统访问令牌)时，直接读账户真实余额 quota。
    if (String(config.accountToken || '').trim()) {
      try {
        const r = await fetchAccountQuotaBalance(config, controller.signal, fetchFn);
        return { id, name: config.name, keyRole: 'account', fetchedAt: new Date().toISOString(), ...r };
      } finally { clearTimeout(timer); }
    }
    const keys = configKeys(config);
    const candidates = [
      { role: 'primary', apiKey: keys.primaryApiKey },
      ...(keys.fallbackApiKey ? [{ role: 'fallback', apiKey: keys.fallbackApiKey }] : []),
    ];
    // 待试路径：用户显式配了 balancePath 就只用它；否则默认 /v1/usage 失败后
    // 自动回退到 New API 订阅接口，兼容两类中转而无需逐条手动配置。
    const explicitPath = String(config.balancePath || '').trim();
    const pathsToTry = explicitPath
      ? [normalizeBalancePath(explicitPath, BALANCE_PATH)]
      : [BALANCE_PATH, ...BALANCE_FALLBACK_PATHS];
    try {
      let lastError = '余额接口不可用';
      for (const balancePath of pathsToTry) {
        const attempt = await attemptBalanceAtPath(config, balancePath, candidates, controller, fetchFn);
        if (attempt.ok) {
          return { id, name: config.name, status: 'ok', ...attempt.value, fetchedAt: new Date().toISOString() };
        }
        lastError = attempt.error || lastError;
        // 鉴权错误（401/403）对所有路径都一样，不必再试别的路径。
        if (attempt.authError) break;
      }
      return { id, name: config.name, status: 'error', error: lastError, path: pathsToTry[0], fetchedAt: new Date().toISOString() };
    } finally {
      clearTimeout(timer);
    }
  })().then(value => {
    if (balanceInflight.get(id) === entry) {
      balanceCache.set(id, {
        value,
        fingerprint,
        expiresAt: Date.now() + (value.status === 'ok' ? BALANCE_CACHE_TTL_MS : BALANCE_ERROR_CACHE_TTL_MS),
      });
      balanceInflight.delete(id);
    }
    return value;
  }, error => {
    if (balanceInflight.get(id) === entry) balanceInflight.delete(id);
    throw error;
  });
  entry.promise = task;
  balanceInflight.set(id, entry);
  return task;
}
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => run());
  await Promise.all(workers);
  return results;
}
function targetUrl(baseUrl, incomingPath) {
  const base = baseUrl.replace(/\/$/, '');
  let suffix = incomingPath;
  if (base.endsWith('/v1') && suffix.startsWith('/v1/')) suffix = suffix.slice(3);
  return base + suffix;
}

function readTopLevelJsonBoolean(text, key) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      const start = i;
      i += 1;
      let valueEscaped = false;
      for (; i < text.length; i += 1) {
        const valueChar = text[i];
        if (valueEscaped) valueEscaped = false;
        else if (valueChar === '\\') valueEscaped = true;
        else if (valueChar === '"') break;
      }
      if (depth === 1 && text.slice(start + 1, i) === key) {
        let cursor = i + 1;
        while (/\s/.test(text[cursor] || '')) cursor += 1;
        if (text[cursor] !== ':') return false;
        cursor += 1;
        while (/\s/.test(text[cursor] || '')) cursor += 1;
        return text.startsWith('true', cursor);
      }
      continue;
    }
    if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') depth = Math.max(0, depth - 1);
  }
  return false;
}

// Some OpenAI-compatible gateways reject the Codex/App extension field
// `input[n].namespace`. It is routing metadata rather than model content, so
// remove only that direct field while preserving the rest of the history item.
// Most requests do not contain namespace at all; keep those bodies byte-for-byte
// and avoid a full JSON parse/stringify on the hot path.
function sanitizeResponsesBody(body, incomingPath) {
  if (!body || !new URL(incomingPath, 'http://localhost').pathname.endsWith('/responses')) {
    return { body, removed: 0, streaming: false };
  }
  const text = body.toString('utf8');
  const streaming = readTopLevelJsonBoolean(text, 'stream');
  if (!text.includes('"namespace"')) return { body, removed: 0, streaming };
  try {
    const value = JSON.parse(text);
    if (!Array.isArray(value.input)) return { body, removed: 0, streaming: value.stream === true };
    let removed = 0;
    for (const item of value.input) {
      if (item && typeof item === 'object' && !Array.isArray(item) && Object.hasOwn(item, 'namespace')) {
        delete item.namespace;
        removed += 1;
      }
    }
    return removed
      ? { body: Buffer.from(JSON.stringify(value)), removed, streaming: value.stream === true }
      : { body, removed: 0, streaming: value.stream === true };
  } catch {
    return { body, removed: 0, streaming };
  }
}
async function pipeWebResponse(body, destination, observe, hooks = {}) {
  const source = Readable.fromWeb(body);
  const notify = (name, error) => { try { hooks[name]?.(error); } catch {} };
  // Subscribe BEFORE pipeline: it destroys the other end on error. Recording
  // only its rejection loses which endpoint failed first. Never infer ownership
  // from a later propagated 'close' or ERR_STREAM_PREMATURE_CLOSE.
  const onSourceError = error => notify('upstreamError', error);
  const onDestinationError = error => notify('downstreamError', error);
  const onEnd = () => notify('upstreamEnd');
  source.once('error', onSourceError);
  source.once('end', onEnd);
  destination.once('error', onDestinationError);
  try {
    if (!observe) return await pipeline(source, destination);
    await pipeline(source, new Transform({ transform(chunk, encoding, done) {
      try { observe(chunk); } catch (error) { notify('observerError', error); }
      done(null, chunk);
    } }), destination);
  } finally {
    source.off('error', onSourceError);
    source.off('end', onEnd);
    destination.off('error', onDestinationError);
  }
}
async function cancelResponseBody(response) {
  try { await response?.body?.cancel?.(); } catch {}
}

function isStreamingResponsesRequest(body, incomingPath) {
  if (!body || !new URL(incomingPath, 'http://localhost').pathname.endsWith('/responses')) return false;
  try {
    return JSON.parse(body.toString('utf8')).stream === true;
  } catch {
    return false;
  }
}

function responsesStreamTerminalEvent(body) {
  const frames = body.toString('utf8').replace(/\r\n?/g, '\n').split(/\n\n+/);
  for (const frame of frames) {
    let eventName = '';
    const dataLines = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    const data = dataLines.join('\n').trim();
    if (!data) continue;
    if (data === '[DONE]') return 'done';
    try {
      const event = JSON.parse(data);
      const type = event.type || eventName;
      if (['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(type)) {
        return type;
      }
    } catch {
      if (eventName === 'error') return 'error';
    }
  }
  return null;
}

function responsesStreamErrorDetails(body) {
  const frames = body.toString('utf8').replace(/\r\n?/g, '\n').split(/\n\n+/);
  for (const frame of frames) {
    let eventName = '';
    const dataLines = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    const data = dataLines.join('\n').trim();
    if (!data || data === '[DONE]') continue;
    let event;
    try { event = JSON.parse(data); } catch {
      if (eventName === 'error') return { type: 'error', code: '', message: data.slice(0, 240) };
      continue;
    }
    const type = event.type || eventName;
    if (!['error', 'response.failed'].includes(type)) continue;
    const nestedError = event.error || event.response?.error || event.response?.status_details || {};
    const code = String(nestedError.code || event.code || '').trim();
    const message = String(nestedError.message || event.message || '').trim().slice(0, 240);
    return { type, code, message };
  }
  return null;
}

function isKeyOrCapacityError(details) {
  const value = `${details?.code || ''} ${details?.message || ''}`.toLowerCase();
  return /(rate[ _-]?limit|too many pending|pending requests|quota|unauthori[sz]ed|invalid (?:api[ _-]?)?key|authentication|forbidden|\b401\b|\b403\b|\b429\b)/i.test(value);
}

function isRetryableStreamError(details) {
  const code = String(details?.code || '').trim().toLowerCase().replaceAll('-', '_');
  if (['stream_timeout', 'upstream_timeout', 'timeout'].includes(code)) return true;
  const message = String(details?.message || '').toLowerCase();
  return /(?:stream|upstream).*(?:timed? out|timeout)/i.test(message);
}

async function bufferWebResponse(body, limit = STREAM_BUFFER_LIMIT_BYTES, observe) {
  const chunks = [];
  let size = 0;
  for await (const chunk of Readable.fromWeb(body)) {
    const buffer = Buffer.from(chunk);
    if (buffer.length) observe?.(buffer);
    size += buffer.length;
    if (size > limit) throw new Error(`Upstream response exceeded ${limit} byte retry buffer`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

function isTransientStatus(status) {
  return [408, 425, 429, 500, 502, 503, 504].includes(status);
}

function retryDelay(attemptNumber) {
  const cap = Math.min(30_000, UPSTREAM_RETRY_BASE_DELAY_MS * (2 ** Math.max(0, attemptNumber - 1)));
  return Math.floor(cap * (0.5 + Math.random() * 0.5));
}

function retryDelayForResponse(upstream, attemptNumber) {
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const delay = Number.isFinite(seconds)
      ? seconds * 1000
      : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(delay) && delay > 0) return Math.min(delay, 60_000);
  }
  return retryDelay(attemptNumber);
}

function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    let settled = false;
    let timer;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    timer.unref?.();
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function retryAllowed(req, headers, streamingResponses) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return true;
  const pathname = new URL(req.url, 'http://localhost').pathname;
  return streamingResponses || pathname.endsWith('/responses') || Boolean(headers['idempotency-key'] || headers['x-client-request-id']);
}

function remainingAttemptTimeout(startedAt, configuredTimeoutMs, totalTimeoutMs = UPSTREAM_TOTAL_TIMEOUT_MS) {
  if (totalTimeoutMs === 0) return Math.max(1, configuredTimeoutMs);
  return Math.max(1, Math.min(configuredTimeoutMs, totalTimeoutMs - (Date.now() - startedAt)));
}

function totalTimeRemaining(startedAt, totalTimeoutMs) {
  return totalTimeoutMs === 0 || Date.now() - startedAt < totalTimeoutMs;
}

function attemptAllowed(attemptNumber, maxAttempts) {
  return maxAttempts === 0 || attemptNumber <= maxAttempts;
}

function retryAllowedForAttempt(attemptNumber, maxAttempts) {
  return maxAttempts === 0 || attemptNumber < maxAttempts;
}

function retryDelayWithinDeadline(delayMs, startedAt, totalTimeoutMs) {
  if (totalTimeoutMs === 0) return delayMs;
  return Math.min(delayMs, remainingAttemptTimeout(startedAt, totalTimeoutMs, totalTimeoutMs));
}

function retryLimitLabel(maxAttempts) {
  return maxAttempts === 0 ? 'unlimited' : String(maxAttempts);
}

function logUpstreamFailure(key, message, error) {
  runtime.upstreamFailures += 1;
  runtime.lastUpstreamFailureAt = new Date().toISOString();
  runtime.lastUpstreamFailure = message;
  const now = Date.now();
  const previous = errorLogState.get(key) || { count: 0, at: 0 };
  previous.count += 1;
  if (DEBUG_UPSTREAM_ERRORS || now - previous.at >= ERROR_LOG_THROTTLE_MS) {
    const suffix = previous.count > 1 ? `; suppressed=${previous.count - 1}` : '';
    console.error(`${message}${suffix}${error ? `: ${error.message || error}` : ''}`);
    if (DEBUG_UPSTREAM_ERRORS && error?.stack) console.error(error.stack);
    errorLogState.set(key, { count: 0, at: now });
  } else {
    errorLogState.set(key, previous);
  }
}

function upstreamHeaders(upstream, active, compatibility, extra = {}) {
  const headers = {};
  const dynamicHopByHop = new Set(String(upstream.headers.get('connection') || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
  upstream.headers.forEach((value, key) => {
    if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade', 'set-cookie'].includes(key)
      && !dynamicHopByHop.has(key)) headers[key] = value;
  });
  headers['x-codex-hot-switch'] = encodeURIComponent(active.name);
  if (compatibility.removed) headers['x-codex-compat-removed-namespace'] = String(compatibility.removed);
  return { ...headers, ...extra };
}

function writeStreamError(res, message) {
  if (res.destroyed || res.writableEnded) return;
  const event = { type: 'error', code: 'hot_switch_stream_retry_exhausted', message, sequence_number: 0 };
  res.end(`event: error\ndata: ${JSON.stringify(event)}\n\n`);
}

function modelsProbeEndpoint(baseUrl) {
  const parsed = new URL(normalizeBaseUrl(baseUrl));
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const withV1 = /\/v1$/i.test(cleanPath) ? cleanPath : `${cleanPath}/v1`;
  return `${parsed.origin}${withV1}/models`;
}

async function pingSingleKey({ url, apiKey, authMode = 'openai', authScheme = 'bearer', fetchFn = fetch, timeoutMs = 8000 }) {
  const started = Date.now();
  const headers = { accept: 'application/json' };
  if (authMode === 'claude') {
    headers['anthropic-version'] = '2023-06-01';
    if (authScheme === 'x-api-key') headers['x-api-key'] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
  } else {
    headers.authorization = `Bearer ${apiKey}`;
    headers['api-key'] = apiKey;
  }
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const headerLatencyMs = Date.now() - started;
    let snippet = '';
    try { snippet = await readResponseText(response, 64 * 1024); } catch {}
    let modelCount = null;
    let errorMessage = '';
    if (snippet) {
      try {
        const parsed = JSON.parse(snippet);
        if (Array.isArray(parsed?.data)) modelCount = parsed.data.length;
        else if (Array.isArray(parsed?.models)) modelCount = parsed.models.length;
        errorMessage = String(parsed?.error?.message || parsed?.message || '').trim();
      } catch {}
    }
    const status = response.ok
      ? 'ok'
      : response.status === 429
        ? 'rate_limited'
        : (response.status === 401 || response.status === 403)
          ? 'unauthorized'
          : (response.status === 404 || response.status === 405)
            ? 'reachable'
            : 'error';
    return {
      status,
      httpStatus: response.status,
      latencyMs: headerLatencyMs,
      modelCount,
      error: response.ok ? null : redactSecretsInText(errorMessage || `HTTP ${response.status}`, [apiKey]).slice(0, 180),
    };
  } catch (error) {
    const isTimeout = error?.name === 'TimeoutError' || /timed?\s*out|timeout/i.test(String(error?.message || ''));
    return {
      status: isTimeout ? 'timeout' : 'error',
      httpStatus: null,
      latencyMs: Date.now() - started,
      modelCount: null,
      error: isTimeout ? `测速超时 (${timeoutMs}ms)` : redactSecretsInText(error?.message || error, [apiKey]).slice(0, 180),
    };
  }
}

async function pingUpstreamRoute({ id, name, baseUrl, primaryKey, fallbackKey = '', authMode = 'openai', authScheme = 'bearer', fetchFn = fetch, timeoutMs = 8000 }) {
  const checkedAt = new Date().toISOString();
  if (!primaryKey) {
    return { id, name, status: 'error', httpStatus: null, latencyMs: null, keyRole: 'primary', error: '线路缺少主 Key', checkedAt };
  }
  let url;
  try { url = modelsProbeEndpoint(baseUrl); }
  catch (error) {
    return { id, name, status: 'error', httpStatus: null, latencyMs: null, keyRole: 'primary', error: redactSecretsInText(error.message, [primaryKey, fallbackKey]), checkedAt };
  }
  const primary = await pingSingleKey({ url, apiKey: primaryKey, authMode, authScheme, fetchFn, timeoutMs });
  if ((primary.status === 'unauthorized' || primary.status === 'rate_limited') && fallbackKey && fallbackKey !== primaryKey) {
    const fallback = await pingSingleKey({ url, apiKey: fallbackKey, authMode, authScheme, fetchFn, timeoutMs });
    if (fallback.status === 'ok' || fallback.status === 'reachable') {
      return {
        id,
        name,
        ...fallback,
        status: 'fallback_ok',
        keyRole: 'fallback',
        primaryStatus: primary.status,
        checkedAt,
      };
    }
  }
  return { id, name, ...primary, keyRole: 'primary', checkedAt };
}

async function api(req, res, pathname) {
  if (pathname === '/api/claude/routes' && req.method === 'GET') {
    return sendJson(res, 200, claudeRoutes.publicClaudeStore(claudeStore.read()));
  }
  if (pathname === '/api/claude/cockpit' && req.method === 'GET') {
    const existing = new Set(claudeStore.read().accounts.map(account => account.cockpitId).filter(Boolean));
    const accounts = claudeRoutes.readCockpitAccounts(CLAUDE_COCKPIT_DIR).map(item => ({
      cockpitId: item.cockpitId, name: item.name, baseUrl: item.baseUrl, keyPreview: claudeRoutes.maskKey(item.apiKey),
      modelCount: item.models.length, error: item.error, imported: existing.has(item.cockpitId),
    }));
    return sendJson(res, 200, { dir: CLAUDE_COCKPIT_DIR, accounts });
  }
  if (pathname === '/api/claude/import' && req.method === 'POST') {
    const body = await bodyJson(req);
    const wanted = Array.isArray(body?.ids) ? new Set(body.ids.map(String)) : null;
    const items = claudeRoutes.readCockpitAccounts(CLAUDE_COCKPIT_DIR).filter(item => !wanted || wanted.has(item.cockpitId));
    const { store, summary } = await claudeStore.importAccountsAsync(items);
    return sendJson(res, 200, { ...claudeRoutes.publicClaudeStore(store), summary });
  }
  // Claude 线路余额复用 Codex 余额逻辑；缓存键加 claude: 前缀避免与 Codex 线路冲突。
  const claudeBalanceConfig = account => ({
    id: `claude:${account.id}`, name: account.name, baseUrl: account.baseUrl, apiKey: account.apiKey,
    fallbackApiKey: account.fallbackApiKey, balancePath: account.balancePath, allowCrossOriginBalance: account.allowCrossOriginBalance,
    accountToken: account.accountToken, accountUserId: account.accountUserId,
  });
  const claudeBalanceResult = async (account, force) => ({ ...(await fetchConfigBalance(claudeBalanceConfig(account), { force })), id: account.id });
  const checkClaudeBalancePath = account => {
    if (account.balancePath) balanceTargetUrl(account, normalizeBalancePath(account.balancePath, BALANCE_PATH));
  };
  if (pathname === '/api/claude/routes' && req.method === 'POST') {
    const input = await bodyJson(req);
    try {
      const { store, account } = await claudeStore.addAsync({ ...input, apiKey: input.apiKey ?? input.primaryApiKey }, { check: checkClaudeBalancePath });
      return sendJson(res, 201, { ...claudeRoutes.publicClaudeStore(store), account: claudeRoutes.publicClaudeAccount(account, store.activeId) });
    } catch (error) { return sendJson(res, 400, { error: redactSecretsInText(error.message, [input?.apiKey, input?.primaryApiKey, input?.fallbackApiKey, input?.accountToken]) }); }
  }
  if (req.method === 'POST' && pathname === '/api/claude/ping') {
    const pings = await mapWithConcurrency(claudeStore.read().accounts, BALANCE_CONCURRENCY, account => pingUpstreamRoute({
      id: account.id,
      name: account.name,
      baseUrl: account.baseUrl,
      primaryKey: String(account.apiKey || '').trim(),
      fallbackKey: String(account.fallbackApiKey || '').trim(),
      authMode: 'claude',
      authScheme: account.authScheme || 'bearer',
    }));
    return sendJson(res, 200, { pings });
  }
  const claudePingMatch = pathname.match(/^\/api\/claude\/routes\/([\w-]+)\/ping$/);
  if (claudePingMatch && req.method === 'POST') {
    const account = claudeStore.read().accounts.find(item => item.id === claudePingMatch[1]);
    if (!account) return sendJson(res, 404, { error: 'Claude 线路不存在' });
    const result = await pingUpstreamRoute({
      id: account.id,
      name: account.name,
      baseUrl: account.baseUrl,
      primaryKey: String(account.apiKey || '').trim(),
      fallbackKey: String(account.fallbackApiKey || '').trim(),
      authMode: 'claude',
      authScheme: account.authScheme || 'bearer',
    });
    return sendJson(res, 200, result);
  }
  if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/claude/balances') {
    const balances = await mapWithConcurrency(claudeStore.read().accounts, BALANCE_CONCURRENCY,
      account => claudeBalanceResult(account, req.method === 'POST'));
    return sendJson(res, 200, { path: BALANCE_PATH, balances });
  }
  if (req.method === 'GET' && pathname === '/api/claude/diagnostics') {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const routeId = params.get('routeId');
    const limit = Math.min(50, Math.max(1, Number.parseInt(params.get('limit'), 10) || 50));
    const requests = claudeRoutes.recentRequests.filter(item => !routeId || item.routeId === routeId).slice(0, limit);
    return sendJson(res, 200, { requests });
  }
  // 智商测试弹窗的模型下拉：只列模型，不做探活，失败时回落到已保存的 models 列表。
  const claudeModelsMatch = pathname.match(/^\/api\/claude\/routes\/([\w-]+)\/models$/);
  if (claudeModelsMatch && req.method === 'GET') {
    const account = claudeStore.read().accounts.find(item => item.id === claudeModelsMatch[1]);
    if (!account) return sendJson(res, 404, { error: 'Claude 线路不存在' });
    const apiKey = String(account.apiKey || '').trim();
    const saved = Array.isArray(account.models) ? account.models : [];
    if (!apiKey) return sendJson(res, 200, { models: saved, efforts: REASONING_EFFORTS, source: 'saved', error: '线路缺少 Key' });
    try {
      const found = await discoverModels({ siteUrl: account.baseUrl, apiKey, protocol: 'auto' });
      const live = found.models.map(model => model.id);
      const merged = [...new Set([...live, ...saved])];
      return sendJson(res, 200, { models: merged, efforts: REASONING_EFFORTS, protocol: found.protocol, source: merged.length ? 'live' : 'saved', elapsedMs: found.elapsedMs });
    } catch (error) {
      const message = String(error.message || '获取模型失败');
      return sendJson(res, 200, { models: saved, efforts: REASONING_EFFORTS, source: 'saved', error: redactSecretsInText(message, [apiKey]) });
    }
  }
  const claudeGenerateMatch = pathname.match(/^\/api\/claude\/routes\/([\w-]+)\/generate$/);
  if (claudeGenerateMatch && req.method === 'POST') {
    const account = claudeStore.read().accounts.find(item => item.id === claudeGenerateMatch[1]);
    if (!account) return sendJson(res, 404, { error: 'Claude 线路不存在' });
    const apiKey = String(account.apiKey || '').trim();
    if (!apiKey) return sendJson(res, 400, { error: '线路缺少 Key' });
    const input = await bodyJson(req);
    try {
      const result = await generateContent({
        siteUrl: account.baseUrl, apiKey, protocol: 'auto',
        model: typeof input.model === 'string' ? input.model : '',
        prompt: String(input.prompt || ''),
      }, generateOptions(input, req));
      return sendJson(res, 200, result);
    } catch (error) {
      const message = String(error.message || '生成失败');
      return sendJson(res, error.statusCode || 502, { error: redactSecretsInText(message, [apiKey, account.fallbackApiKey]) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/claude/probe-models') {
    const input = await bodyJson(req);
    let apiKey = String(input?.apiKey || '').trim();
    let authScheme = input?.authScheme === 'x-api-key' ? 'x-api-key' : 'bearer';
    let baseUrl = String(input?.baseUrl || '').trim();
    // 编辑已有线路且没重新填 Key 时，用已保存的 Key 探活。
    const routeId = String(input?.routeId || '').trim();
    if (routeId && (!apiKey || !baseUrl)) {
      const account = claudeStore.read().accounts.find(item => item.id === routeId);
      if (account) {
        if (!apiKey) { apiKey = account.apiKey; authScheme = account.authScheme || authScheme; }
        if (!baseUrl) baseUrl = account.baseUrl;
      }
    }
    try {
      const result = await claudeModelProbe.probeClaudeModels({
        baseUrl, apiKey, authScheme,
        clientModels: Array.isArray(input?.clientModels) ? input.clientModels : [],
        probe: input?.probe !== false,
      });
      return sendJson(res, 200, result);
    } catch (error) {
      const message = String(error.message || '模型探测失败');
      return sendJson(res, error.statusCode || 502, { error: redactSecretsInText(message, [apiKey]) });
    }
  }
  const claudeBalanceMatch = pathname.match(/^\/api\/claude\/routes\/([\w-]+)\/balance$/);
  if (claudeBalanceMatch && (req.method === 'GET' || req.method === 'POST')) {
    const account = claudeStore.read().accounts.find(item => item.id === claudeBalanceMatch[1]);
    if (!account) return sendJson(res, 404, { error: 'Claude 线路不存在' });
    return sendJson(res, 200, await claudeBalanceResult(account, req.method === 'POST'));
  }
  const claudeMatch = pathname.match(/^\/api\/claude\/routes\/([\w-]+)(\/activate)?$/);
  if (claudeMatch && req.method === 'PUT' && !claudeMatch[2]) {
    const input = await bodyJson(req);
    if (Object.hasOwn(input, 'primaryApiKey') && !Object.hasOwn(input, 'apiKey')) input.apiKey = input.primaryApiKey;
    let result;
    try { result = await claudeStore.updateAsync(claudeMatch[1], input, { check: checkClaudeBalancePath }); }
    catch (error) { return sendJson(res, 400, { error: redactSecretsInText(error.message, [input?.apiKey, input?.primaryApiKey, input?.fallbackApiKey, input?.accountToken]) }); }
    if (!result) return sendJson(res, 404, { error: 'Claude 线路不存在' });
    clearBalanceCache(`claude:${claudeMatch[1]}`);
    return sendJson(res, 200, { ...claudeRoutes.publicClaudeStore(result.store), account: claudeRoutes.publicClaudeAccount(result.account, result.store.activeId) });
  }
  if (claudeMatch && req.method === 'POST' && claudeMatch[2]) {
    const store = await claudeStore.activateAsync(claudeMatch[1]);
    if (!store) return sendJson(res, 404, { error: 'Claude 线路不存在' });
    return sendJson(res, 200, claudeRoutes.publicClaudeStore(store));
  }
  if (claudeMatch && req.method === 'DELETE' && !claudeMatch[2]) {
    const store = await claudeStore.removeAsync(claudeMatch[1]);
    if (!store) return sendJson(res, 404, { error: 'Claude 线路不存在' });
    clearBalanceCache(`claude:${claudeMatch[1]}`);
    return sendJson(res, 200, claudeRoutes.publicClaudeStore(store));
  }
  if (req.method === 'POST' && pathname === '/api/credibility-test/models') {
    return handleDiscoverModels(req, res);
  }
  if (req.method === 'POST' && pathname === '/api/credibility-test/stream') {
    return handleDetectStream(req, res);
  }
  if (req.method === 'POST' && pathname === '/api/admin/drain') {
    runtime.draining = true;
    runtime.drainStartedAt ||= new Date().toISOString();
    return sendJson(res, 200, { ok: true, draining: true, activeProxyRequests: runtime.activeProxyRequests });
  }
  if (req.method === 'POST' && pathname === '/api/admin/resume') {
    runtime.draining = false;
    runtime.drainStartedAt = null;
    return sendJson(res, 200, { ok: true, draining: false, activeProxyRequests: runtime.activeProxyRequests });
  }
  if (req.method === 'GET' && pathname === '/api/status') {
    const latest = recentRequests[0];
    const requestsVersion = latest
      ? [latest.requestId, latest.upstreamOutcome, latest.deliveryOutcome, latest.transportOutcome,
        latest.severity, latest.upstreamBytes, latest.lastSseEvent, latest.totalMs].join(':')
      : 'empty';
    return sendJson(res, 200, {
      runtime: publicRuntime(true),
      routing: readRouting(`http://127.0.0.1:${PORT}/v1`),
      latestRequestId: latest?.requestId || null,
      requestsVersion,
    });
  }
  if (req.method === 'GET' && pathname === '/api/diagnostics') {
    const query = new URL(req.url, `http://127.0.0.1:${PORT}`).searchParams;
    const routeId = String(query.get('routeId') || '').trim();
    const requestedLimit = Number(query.get('limit'));
    const limit = Number.isSafeInteger(requestedLimit) ? Math.min(50, Math.max(1, requestedLimit)) : 50;
    const requests = recentRequests.filter(request => !routeId || request.routeId === routeId).slice(0, limit);
    return sendJson(res, 200, { runtime: publicRuntime(true),
      routing: readRouting(`http://127.0.0.1:${PORT}/v1`), requests });
  }
  if (req.method === 'GET' && pathname === '/api/codex/detect') {
    const s = readStore();
    const localUrl = `http://127.0.0.1:${PORT}/v1`;
    const codexHomeOpt = codexOnboardHooks.codexHome || undefined;
    const detection = detectCodexRelays({
      codexHome: codexHomeOpt,
      localPort: PORT,
      backupDir: path.join(DATA_DIR, 'codex-config-backups'),
      allowBackupFallback: s.configs.length === 0,
    });
    return sendJson(res, 200, {
      routing: readRouting(localUrl, codexHomeOpt ? { directory: codexHomeOpt } : {}),
      ...publicCodexDetection(detection, s),
    });
  }
  if (req.method === 'POST' && pathname === '/api/codex/restart-app') {
    const input = await bodyJson(req);
    try {
      const appRestart = await restartCodexDesktopApp({ onlyIfRunning: input.onlyIfRunning === true });
      return sendJson(res, 200, { ok: true, appRestart });
    } catch (error) {
      return sendJson(res, 503, { error: { message: error.message, type: 'hot_switch_restart_app_failed' } });
    }
  }
  if (req.method === 'POST' && pathname === '/api/codex/onboard') {
    const input = await bodyJson(req);
    const connectLocal = input.connectLocal !== false;
    const restartApp = input.restartApp !== false;
    const localUrl = `http://127.0.0.1:${PORT}/v1`;
    const codexHomeOpt = codexOnboardHooks.codexHome || undefined;
    const beforeStore = readStore();
    const detection = detectCodexRelays({
      codexHome: codexHomeOpt,
      localPort: PORT,
      backupDir: path.join(DATA_DIR, 'codex-config-backups'),
      allowBackupFallback: beforeStore.configs.length === 0,
    });

    let candidate = detection.primary;
    if (input.baseUrl) {
      const normalizedTarget = normalizeBaseUrl(input.baseUrl);
      candidate = detection.candidates.find(c => c.baseUrl.toLowerCase() === normalizedTarget.toLowerCase()) || {
        provider: String(input.provider || 'custom'),
        name: String(input.name || '').trim() || new URL(normalizedTarget).hostname,
        baseUrl: normalizedTarget,
        apiKey: String(input.apiKey || '').trim(),
        hasApiKey: Boolean(String(input.apiKey || '').trim()),
        requiresOpenaiAuth: true,
      };
    } else if (input.provider) {
      candidate = detection.candidates.find(c => c.provider.toLowerCase() === String(input.provider).toLowerCase()) || candidate;
    }

    let action = 'reused_active';
    let targetRouteId = null;
    let importedCount = 0;
    const importAll = input.importAll !== false && !input.baseUrl && !input.provider;

    if (candidate) {
      const overrideApiKey = String(input.apiKey || '').trim();
      const normalizedCandidateUrl = normalizeBaseUrl(candidate.baseUrl);
      const existingSameUrl = beforeStore.configs.find(c => c.baseUrl.toLowerCase() === normalizedCandidateUrl.toLowerCase());
      if (!candidate.hasApiKey && !overrideApiKey && !existingSameUrl) {
        return sendJson(res, 422, {
          error: '检测到当前 Codex 中转站 URL，但未找到 API Key，请补充 Key 后完成配置',
          code: 'API_KEY_REQUIRED',
          detected: publicCodexDetection(detection, beforeStore).primary,
        });
      }
      const { result } = await mutateStore(store => {
        let primaryOutcome;
        if (!candidate.hasApiKey && !overrideApiKey) {
          const found = store.configs.find(c => c.baseUrl.toLowerCase() === normalizedCandidateUrl.toLowerCase());
          if (!found) throw new HttpError(422, '缺少 API Key');
          store.activeId = found.id;
          primaryOutcome = { action: 'reused_existing', route: found, extraImported: 0 };
        } else {
          const upserted = upsertRelayIntoStore(store, candidate, {
            normalizeBaseUrl,
            overrideName: input.name,
            overrideApiKey,
          });
          primaryOutcome = { ...upserted, extraImported: 0 };
        }
        const primaryRouteId = primaryOutcome.route.id;
        if (importAll) {
          for (const extra of detection.candidates) {
            if (extra === candidate || extra.isOfficialOpenAi || !extra.hasApiKey) continue;
            try {
              const extraOutcome = upsertRelayIntoStore(store, extra, { normalizeBaseUrl });
              if (extraOutcome.action === 'imported') primaryOutcome.extraImported += 1;
            } catch {
              // Skip invalid secondary candidates without failing primary onboarding.
            }
          }
          store.activeId = primaryRouteId;
        }
        return primaryOutcome;
      });
      action = result.action;
      targetRouteId = result.route.id;
      importedCount = (action === 'imported' ? 1 : 0) + (result.extraImported || 0);
      clearBalanceCache(targetRouteId);
    } else if (beforeStore.configs.length > 0) {
      const { result } = await mutateStore(store => {
        if (!store.activeId || !store.configs.some(c => c.id === store.activeId)) {
          store.activeId = store.configs[0].id;
        }
        return store.configs.find(c => c.id === store.activeId) || null;
      });
      targetRouteId = result?.id || null;
    } else {
      return sendJson(res, 404, {
        error: '当前 Codex 配置中未检测到外部中转站 URL，请点击「新增线路」添加中转站',
        code: 'NO_CODEX_RELAY_FOUND',
      });
    }

    if (connectLocal) {
      try {
        await switchCodexToLocal();
      } catch (error) {
        return sendJson(res, 503, { error: { message: error.message, type: 'hot_switch_local_routing_failed' } });
      }
    }

    let appRestart = null;
    if (restartApp) {
      try {
        appRestart = await restartCodexDesktopApp();
      } catch (error) {
        appRestart = { ok: false, error: error.message };
      }
    }

    const afterStore = readStore();
    const activeRoute = afterStore.configs.find(c => c.id === (targetRouteId || afterStore.activeId)) || null;
    return sendJson(res, 200, {
      ok: true,
      action,
      importedCount,
      activeId: afterStore.activeId,
      route: activeRoute ? publicConfig(activeRoute) : null,
      routing: readRouting(localUrl, codexHomeOpt ? { directory: codexHomeOpt } : {}),
      appRestart,
    });
  }
  if (req.method === 'GET' && pathname === '/api/configs') {
    const s = readStore();
    return sendJson(res, 200, { activeId: s.activeId, configs: s.configs.map(publicConfig) });
  }
  if (req.method === 'POST' && pathname === '/api/configs/ping') {
    const s = readStore();
    const pings = await mapWithConcurrency(s.configs, BALANCE_CONCURRENCY, config => {
      const keys = configKeys(config);
      return pingUpstreamRoute({
        id: config.id,
        name: config.name,
        baseUrl: config.baseUrl,
        primaryKey: keys.primaryApiKey,
        fallbackKey: keys.fallbackApiKey,
        authMode: 'openai',
      });
    });
    return sendJson(res, 200, { pings });
  }
  const pingMatch = pathname.match(/^\/api\/configs\/([^/]+)\/ping$/);
  if (pingMatch && req.method === 'POST') {
    const config = readStore().configs.find(item => item.id === pingMatch[1]);
    if (!config) return sendJson(res, 404, { error: '配置不存在' });
    const keys = configKeys(config);
    const result = await pingUpstreamRoute({
      id: config.id,
      name: config.name,
      baseUrl: config.baseUrl,
      primaryKey: keys.primaryApiKey,
      fallbackKey: keys.fallbackApiKey,
      authMode: 'openai',
    });
    return sendJson(res, 200, result);
  }
  const generateMatch = pathname.match(/^\/api\/configs\/([^/]+)\/generate$/);
  if (generateMatch && req.method === 'POST') {
    const config = readStore().configs.find(item => item.id === generateMatch[1]);
    if (!config) return sendJson(res, 404, { error: '配置不存在' });
    const { primaryApiKey, fallbackApiKey } = configKeys(config);
    if (!primaryApiKey) return sendJson(res, 400, { error: '线路缺少主 Key' });
    const input = await bodyJson(req);
    try {
      const result = await generateContent({
        siteUrl: config.baseUrl, apiKey: primaryApiKey, protocol: 'auto',
        model: typeof input.model === 'string' ? input.model : '',
        prompt: String(input.prompt || ''),
      }, generateOptions(input, req));
      return sendJson(res, 200, result);
    } catch (error) {
      const message = String(error.message || '生成失败');
      return sendJson(res, error.statusCode || 502, { error: redactSecretsInText(message, [primaryApiKey, fallbackApiKey]) });
    }
  }
  const routeModelsMatch = pathname.match(/^\/api\/configs\/([^/]+)\/models(?:\/(import))?$/);
  if (routeModelsMatch && ((req.method === 'GET' && !routeModelsMatch[2]) || (req.method === 'POST' && routeModelsMatch[2] === 'import'))) {
    const routeId = routeModelsMatch[1];
    const config = readStore().configs.find(item => item.id === routeId);
    if (!config) return sendJson(res, 404, { error: '配置不存在' });
    const fingerprint = configKeyFingerprint(config);
    if (req.method === 'GET') {
      const { primaryApiKey, fallbackApiKey } = configKeys(config);
      try {
        const result = await discoverModels({ siteUrl: config.baseUrl, apiKey: primaryApiKey, protocol: 'auto' });
        const models = result.models.filter(model => typeof model.id === 'string' && model.id.trim());
        discoveredRouteModels.set(routeId, { fingerprint, expiresAt: Date.now() + ROUTE_MODELS_CACHE_MS, models });
        let imported = new Set();
        let catalogError = null;
        try { imported = new Set(readCatalogModelIds()); }
        catch (error) { catalogError = error.message; }
        return sendJson(res, 200, { routeId, protocol: result.protocol, elapsedMs: result.elapsedMs,
          efforts: REASONING_EFFORTS,
          importAvailable: !catalogError, ...(catalogError ? { catalogError } : {}),
          models: models.map(model => ({ ...model, imported: imported.has(model.id) })) });
      } catch (error) {
        discoveredRouteModels.delete(routeId);
        const message = String(error.message || '获取模型失败');
        return sendJson(res, error.statusCode || 502, { error: redactSecretsInText(message, [primaryApiKey, fallbackApiKey]) });
      }
    }
    const input = await bodyJson(req);
    const ids = input?.modelIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 256)) {
      return sendJson(res, 400, { error: '请选择 1–500 个有效模型' });
    }
    const cached = discoveredRouteModels.get(routeId);
    if (!cached || cached.fingerprint !== fingerprint || cached.expiresAt <= Date.now()) {
      return sendJson(res, 409, { error: '模型列表已过期，请重新获取当前线路模型' });
    }
    const allowed = new Set(cached.models.map(model => model.id));
    const selected = [...new Set(ids.map(id => id.trim()))];
    if (selected.some(id => !allowed.has(id))) return sendJson(res, 400, { error: '所选模型不在刚获取的线路列表中' });
    try { return sendJson(res, 200, importModels(selected)); }
    catch (error) { return sendJson(res, error.statusCode || 500, { error: `导入模型失败：${error.message}` }); }
  }
  if (req.method === 'POST' && pathname === '/api/routing/restore') {
    try {
      await restoreCodexToCcSwitch();
      return sendJson(res, 200, { ok: true, routing: readRouting(`http://127.0.0.1:${PORT}/v1`) });
    } catch (error) {
      return sendJson(res, 503, { error: { message: error.message, type: 'hot_switch_restore_failed' } });
    }
  }
  if ((req.method === 'GET' || req.method === 'POST') && pathname === '/api/balances') {
    const s = readStore();
    const results = await mapWithConcurrency(
      s.configs,
      BALANCE_CONCURRENCY,
      config => fetchConfigBalance(config, { force: req.method === 'POST' }),
    );
    return sendJson(res, 200, { path: BALANCE_PATH, balances: results });
  }
  const balanceMatch = pathname.match(/^\/api\/configs\/([^/]+)\/balance$/);
  if (balanceMatch && (req.method === 'GET' || req.method === 'POST')) {
    const s = readStore();
    const config = s.configs.find(item => item.id === balanceMatch[1]);
    if (!config) return sendJson(res, 404, { error: '配置不存在' });
    return sendJson(res, 200, await fetchConfigBalance(config, { force: req.method === 'POST' }));
  }
  if (req.method === 'POST' && pathname === '/api/configs') {
    const input = await bodyJson(req);
    const primaryApiKey = String(input.primaryApiKey ?? input.apiKey ?? '').trim();
    const fallbackApiKey = String(input.fallbackApiKey ?? '').trim();
    if (!input.name || !input.baseUrl || !primaryApiKey) return sendJson(res, 400, { error: '名称、URL、主 Key 均为必填' });
    const item = {
      id: nodeCrypto.randomUUID(),
      name: String(input.name).trim(),
      baseUrl: normalizeBaseUrl(input.baseUrl),
      ...(input.officialUrl ? { officialUrl: normalizeOfficialUrl(input.officialUrl, input.baseUrl) } : {}),
      ...(input.balancePath ? { balancePath: normalizeBalancePath(input.balancePath, BALANCE_PATH) } : {}),
      ...(input.allowCrossOriginBalance === true ? { allowCrossOriginBalance: true } : {}),
      ...(String(input.accountToken || '').trim() ? { accountToken: String(input.accountToken).trim() } : {}),
      ...(String(input.accountUserId || '').trim() ? { accountUserId: String(input.accountUserId).trim() } : {}),
      apiKey: primaryApiKey,
      ...(fallbackApiKey ? { fallbackApiKey } : {}),
      createdAt: new Date().toISOString(),
    };
    if (item.balancePath) balanceTargetUrl(item, item.balancePath);
    const { store: s } = await mutateStore(store => {
      store.configs.push(item);
      if (!store.activeId) store.activeId = item.id;
    });
    return sendJson(res, 201, { activeId: s.activeId, config: publicConfig(item) });
  }
  const match = pathname.match(/^\/api\/configs\/([^/]+)(?:\/(activate))?$/);
  if (match && req.method === 'POST' && match[2] === 'activate') {
    const input = await bodyJson(req);
    const beforeSwitch = readStore();
    if (!beforeSwitch.configs.some(c => c.id === match[1])) return sendJson(res, 404, { error: '配置不存在' });
    const localUrl = `http://127.0.0.1:${PORT}/v1`;
    const alreadyConnected = readRouting(localUrl).usesLocalProxy === true;
    if (input.connectLocal === true && !alreadyConnected) {
      try {
        await switchCodexToLocal();
      } catch (error) {
        return sendJson(res, 503, { error: { message: error.message, type: 'hot_switch_local_routing_failed' } });
      }
    }
    // The routing script can take several seconds. Re-read after the await so
    // a concurrent route edit/add/delete is never overwritten by a stale store.
    const { store: s } = await mutateStore(store => {
      if (!store.configs.some(c => c.id === match[1])) throw new HttpError(409, '线路在切换过程中已被删除');
      store.activeId = match[1];
    });
    return sendJson(res, 200, { ok: true, activeId: s.activeId,
      localRouting: input.connectLocal === true,
      routing: readRouting(localUrl) });
  }
  if (match && req.method === 'PUT' && !match[2]) {
    const input = await bodyJson(req);
    const { result: updated } = await mutateStore(s => {
      const c = s.configs.find(x => x.id === match[1]);
      if (!c) throw new HttpError(404, '配置不存在');
      const updated = { ...c };
      if (input.name) updated.name = String(input.name).trim();
      if (input.baseUrl) updated.baseUrl = normalizeBaseUrl(input.baseUrl);
      if (Object.hasOwn(input, 'officialUrl')) {
        const officialUrl = String(input.officialUrl || '').trim();
        if (officialUrl) updated.officialUrl = normalizeOfficialUrl(officialUrl, updated.baseUrl);
        else delete updated.officialUrl;
      }
      if (Object.hasOwn(input, 'balancePath')) {
        const balancePath = String(input.balancePath || '').trim();
        if (balancePath) updated.balancePath = normalizeBalancePath(balancePath, BALANCE_PATH);
        else delete updated.balancePath;
      }
      if (Object.hasOwn(input, 'allowCrossOriginBalance')) {
        if (typeof input.allowCrossOriginBalance !== 'boolean') throw new HttpError(400, 'allowCrossOriginBalance 必须是布尔值');
        if (input.allowCrossOriginBalance) updated.allowCrossOriginBalance = true;
        else delete updated.allowCrossOriginBalance;
      }
      if (Object.hasOwn(input, 'accountToken')) {
        const accountToken = String(input.accountToken || '').trim();
        if (accountToken) updated.accountToken = accountToken; else delete updated.accountToken;
      }
      if (Object.hasOwn(input, 'accountUserId')) {
        const accountUserId = String(input.accountUserId || '').trim();
        if (accountUserId) updated.accountUserId = accountUserId; else delete updated.accountUserId;
      }
      if (Object.hasOwn(input, 'primaryApiKey')) {
        const primaryApiKey = String(input.primaryApiKey ?? '').trim();
        if (primaryApiKey) updated.apiKey = primaryApiKey;
      } else if (input.apiKey) updated.apiKey = String(input.apiKey).trim();
      if (Object.hasOwn(input, 'fallbackApiKey')) {
        const fallbackApiKey = String(input.fallbackApiKey || '').trim();
        if (fallbackApiKey) updated.fallbackApiKey = fallbackApiKey;
        else delete updated.fallbackApiKey;
      }
      if (!configKeys(updated).primaryApiKey) throw new HttpError(400, '主 Key 不能为空');
      if (updated.balancePath) balanceTargetUrl(updated, updated.balancePath);
      s.configs[s.configs.indexOf(c)] = updated;
      return updated;
    });
    discoveredRouteModels.delete(updated.id);
    resetKeyFailoverState(updated.id);
    clearBalanceCache(updated.id);
    return sendJson(res, 200, { config: publicConfig(updated) });
  }
  if (match && req.method === 'DELETE' && !match[2]) {
    const { store: s } = await mutateStore(store => {
      store.configs = store.configs.filter(x => x.id !== match[1]);
      if (store.activeId === match[1]) store.activeId = store.configs[0]?.id || null;
    });
    discoveredRouteModels.delete(match[1]);
    resetKeyFailoverState(match[1]);
    clearBalanceCache(match[1]);
    return sendJson(res, 200, { ok: true, activeId: s.activeId });
  }
  return sendJson(res, 404, { error: 'Not found' });
}

async function proxy(req, res, options = {}) {
  const streamResponseMode = normalizeStreamResponseMode(options.streamResponseMode || STREAM_RESPONSE_MODE);
  const readStoreFn = options.readStore || readStore;
  const fetchFn = options.fetch || fetch;
  const wait = options.sleep || sleep;
  const delayFor = options.retryDelay || retryDelay;
  const configuredMaxAttempts = positiveInteger(options.maxAttempts, UPSTREAM_MAX_ATTEMPTS);
  const attemptTimeoutMs = positiveInteger(options.attemptTimeoutMs, UPSTREAM_ATTEMPT_TIMEOUT_MS);
  const streamIdleTimeoutMs = positiveInteger(options.streamIdleTimeoutMs, STREAM_IDLE_TIMEOUT_MS);
  const configuredTotalTimeoutMs = positiveInteger(options.totalTimeoutMs, UPSTREAM_TOTAL_TIMEOUT_MS);
  const probeIntervalMs = positiveInteger(options.primaryProbeIntervalMs, PRIMARY_KEY_PROBE_INTERVAL_MS);
  const startedAt = Date.now();
  const requestLog = options.diagnosticLog || diagnosticLog;
  function persist(event) {
    try { requestLog?.write({ ...timing.entry, schemaVersion: 3, event, at: new Date().toISOString() }); } catch {}
  }
  runtime.activeProxyRequests += 1;
  const downstreamAbort = new AbortController();
  const abortDownstream = () => {
    if (!downstreamAbort.signal.aborted && !res.writableEnded) {
      timing?.disconnect('downstream', 'client_close');
      downstreamAbort.abort(new Error('Downstream client disconnected'));
    }
  };
  const finishDownstream = () => timing?.downstreamFinished?.();
  req.once?.('aborted', abortDownstream);
  res.once?.('close', abortDownstream);
  res.once?.('finish', finishDownstream);
  let s;
  let active;
  let rawRequestBody;
  let compatibility;
  let requestBody;
  let streamingResponses;
  let responsesRequest;
  let requestCanRetry;
  let networkRetryAllowed;
  let requestIdempotencyKey;
  let forwardedHeaders;
  let upstreamUrl;
  let timing;
  let attemptTimeout;
  let failureLogged = false;
  let lastAttemptIsSse = false;
  function isExpectedClientClosePropagation(first, error) {
    if (first?.side !== 'downstream' || first?.event !== 'client_close') return false;
    for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth++) {
      if (current.code === 'ERR_STREAM_PREMATURE_CLOSE') return true;
    }
    return false;
  }
  function recordTransportFailure(error, side = 'unknown', event = 'pipeline_error') {
    const first = timing.disconnect(side, event, error);
    if (!first) return;
    const expectedClientClose = first.side === 'downstream' && first.event === 'client_close';
    // When the client closes first, pipeline() rejects with
    // ERR_STREAM_PREMATURE_CLOSE as a consequence of that known cancellation.
    // Do not promote the propagated pipeline status into a second red failure.
    if (!timing.entry.error && !isExpectedClientClosePropagation(first, error)) timing.recordError(error);
    if (failureLogged) return;
    failureLogged = true;
    // A source event locates the observed endpoint, not the responsible vendor.
    // Cancellation/timeout and errors AFTER a terminal event are not upstream
    // generation failures. Keep transport and semantic completion independent.
    if (first.side === 'upstream' && !timing.entry.terminalEvent) {
      runtime.upstreamFailures += 1;
      runtime.lastUpstreamFailureAt = new Date().toISOString();
      runtime.lastUpstreamFailure = `Observed upstream transport failure requestId=${timing.entry.requestId}`;
    } else if (first.side === 'downstream') runtime.downstreamDisconnects += 1;
    else if (first.side === 'local_timeout') runtime.localTimeouts += 1;
    else if (first.side === 'local') runtime.localStreamErrors += 1;
    else if (first.side === 'unknown') runtime.unknownStreamErrors += 1;
    if (expectedClientClose) {
      // Client cancellation is a transport observation, not a proxy failure.
      // request_end retains the terminal/delivery result without flooding the
      // supervisor error log or the persistent attempt_error stream.
      persist('client_close');
      return;
    }
    persist('attempt_error');
    console.error(JSON.stringify({ event: 'proxy_transport_end', at: new Date().toISOString(),
      requestId: timing.entry.requestId, processPid: process.pid, attempt: timing.entry.attempts,
      firstDisconnect: first, terminalEvent: timing.entry.terminalEvent, error: timing.entry.error }));
  }
  const streamHooks = {
    upstreamError: error => timing.disconnect('upstream', 'body_error', error),
    downstreamError: error => timing.disconnect('downstream', 'response_error', error),
    upstreamEnd: () => timing.upstreamEnd(),
    observerError: error => { timing.entry.observationTruncated = true; timing.recordError(error); },
  };
  let maxAttempts = configuredMaxAttempts;
  let totalTimeoutMs = configuredTotalTimeoutMs;
  try {
    s = readStoreFn();
    active = s.configs.find(c => c.id === s.activeId);
    if (!active) {
      runtime.activeProxyRequests = Math.max(0, runtime.activeProxyRequests - 1);
      req.off?.('aborted', abortDownstream);
      res.off?.('close', abortDownstream);
      res.off?.('finish', finishDownstream);
      return sendJson(res, 503, { error: { message: '尚未选择上游配置', type: 'hot_switch_no_active_config' } });
    }
    timing = createTiming(active, req, streamResponseMode);
    persist('request_start');
    rawRequestBody = ['GET', 'HEAD'].includes(req.method) ? undefined : await readRequestBody(req, MAX_REQUEST_BODY_BYTES, { retain: true });
    compatibility = sanitizeResponsesBody(rawRequestBody, req.url);
    requestBody = compatibility.body;
    // The request body is read only after the timing entry is created. Extract
    // the requested model now, but keep the body itself out of diagnostics.
    timing.setRequestBody?.(requestBody);
    streamingResponses = compatibility.streaming === true;
    responsesRequest = new URL(req.url, 'http://localhost').pathname.endsWith('/responses');
    if (streamingResponses) {
      maxAttempts = Object.hasOwn(options, 'streamMaxAttempts')
        ? nonNegativeInteger(options.streamMaxAttempts, STREAM_MAX_ATTEMPTS)
        : (Object.hasOwn(options, 'maxAttempts') ? configuredMaxAttempts : STREAM_MAX_ATTEMPTS);
      totalTimeoutMs = Object.hasOwn(options, 'streamTotalTimeoutMs')
        ? nonNegativeInteger(options.streamTotalTimeoutMs, STREAM_TOTAL_TIMEOUT_MS)
        : (Object.hasOwn(options, 'totalTimeoutMs') ? configuredTotalTimeoutMs : STREAM_TOTAL_TIMEOUT_MS);
    }
    requestCanRetry = retryAllowed(req, req.headers, streamingResponses);
    const explicitIdempotency = Boolean(req.headers?.['idempotency-key'] || req.headers?.['x-client-request-id']);
    networkRetryAllowed = ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || explicitIdempotency || responsesRequest;
    requestIdempotencyKey = responsesRequest
      ? (req.headers?.['idempotency-key'] || req.headers?.['x-client-request-id'] || `hot-switch-${nodeCrypto.randomUUID()}`)
      : null;
    const dynamicHopByHop = new Set(String(req.headers.connection || '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean));
    const hopByHop = new Set(['connection', 'content-length', 'expect', 'host', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
      'cookie', 'x-hot-switch-admin-token', 'x-hot-switch-proxy-token', 'forwarded']);
    forwardedHeaders = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (!hopByHop.has(key) && !dynamicHopByHop.has(key) && !key.startsWith('x-forwarded-') && value !== undefined) forwardedHeaders[key] = value;
    }
    if (responsesRequest && !forwardedHeaders['idempotency-key']) {
      forwardedHeaders['idempotency-key'] = requestIdempotencyKey;
    }
    upstreamUrl = targetUrl(active.baseUrl, req.url);
    timing.prepared();
  } catch (error) {
    if (timing) {
      timing.disconnect(downstreamAbort.signal.aborted ? 'downstream' : 'local', 'request_prepare_error', error);
      timing.finish('failed');
      persist('request_end');
    }
    releaseBodyReservation(rawRequestBody);
    runtime.activeProxyRequests = Math.max(0, runtime.activeProxyRequests - 1);
    req.off?.('aborted', abortDownstream);
    res.off?.('close', abortDownstream);
    res.off?.('finish', finishDownstream);
    throw error;
  }
  async function attempt(config, keyAttempt) {
    const url = targetUrl(config.baseUrl, req.url);
    const headers = {
      ...forwardedHeaders,
      authorization: `Bearer ${keyAttempt.apiKey}`,
      'api-key': keyAttempt.apiKey,
    };
    attemptTimeout?.dispose();
    delete timing.entry.timeoutKind;
    const controller = new AbortController();
    let activityTimer;
    let totalTimer;
    let streaming = false;
    const dispose = () => {
      clearTimeout(activityTimer);
      clearTimeout(totalTimer);
    };
    const abort = kind => {
      if (controller.signal.aborted || downstreamAbort.signal.aborted) return;
      dispose();
      timing.entry.timeoutKind = kind;
      const error = new DOMException(kind === 'stream_idle_timeout'
        ? `Upstream stream idle for ${streamIdleTimeoutMs}ms`
        : kind === 'stream_total_timeout'
          ? `Upstream stream exceeded ${totalTimeoutMs}ms total deadline`
          : `Upstream request exceeded ${attemptTimeoutMs}ms timeout`, 'TimeoutError');
      timing.disconnect('local_timeout', kind, error);
      controller.abort(error);
    };
    const armActivity = (ms, kind) => {
      clearTimeout(activityTimer);
      activityTimer = setTimeout(() => abort(kind), ms);
      activityTimer.unref?.();
    };
    armActivity(attemptTimeoutMs, 'upstream_timeout');
    if (totalTimeoutMs > 0) {
      totalTimer = setTimeout(() => abort(streamingResponses ? 'stream_total_timeout' : 'upstream_timeout'),
        Math.max(1, totalTimeoutMs - (Date.now() - startedAt)));
      totalTimer.unref?.();
    }
    attemptTimeout = {
      dispose,
      get aborted() { return controller.signal.aborted; },
      touch() {
        if (streaming && !controller.signal.aborted && !downstreamAbort.signal.aborted) {
          armActivity(streamIdleTimeoutMs, 'stream_idle_timeout');
        }
      },
    };
    const signal = AbortSignal.any([downstreamAbort.signal, controller.signal]);
    // Once a successful SSE response starts, only inactivity (or an explicitly
    // configured total deadline) can time it out. The header timer must not
    // remain armed while an active response body is being streamed.
    try {
      const upstream = await fetchFn(url, { method: req.method, headers, body: requestBody, redirect: 'manual', signal });
      streaming = streamingResponses && upstream.status >= 200 && upstream.status < 300 && (upstream.headers.get('content-type') || '').toLowerCase().includes('text/event-stream');
      if (streaming) attemptTimeout.touch();
      return upstream;
    } catch (error) {
      dispose();
      throw error;
    }
  }
  function observeUpstreamChunk(chunk) {
    if (chunk.length) attemptTimeout?.touch();
    timing.chunk(chunk);
  }
  async function probePrimary(config) {
    const { primaryApiKey } = configKeys(config);
    const url = targetUrl(config.baseUrl, PRIMARY_KEY_PROBE_PATH);
    const probeTimeoutMs = positiveInteger(options.primaryProbeTimeoutMs || process.env.PRIMARY_KEY_PROBE_TIMEOUT_MS, 3000);
    const timeoutSignal = AbortSignal.timeout(Math.min(probeTimeoutMs, remainingAttemptTimeout(startedAt, attemptTimeoutMs, totalTimeoutMs)));
    const signal = AbortSignal.any([downstreamAbort.signal, timeoutSignal]);
    try {
      const upstream = await fetchFn(url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${primaryApiKey}`,
          'api-key': primaryApiKey,
          accept: 'application/json',
        },
        redirect: 'manual',
        signal,
      });
      const healthy = upstream.status >= 200 && upstream.status < 300;
      await cancelResponseBody(upstream);
      if (healthy) {
        markPrimaryHealthy(config);
      } else if (isPrimaryFailureStatus(upstream.status)) {
        markPrimaryFailure(config, `probe HTTP ${upstream.status}`, probeIntervalMs);
        logUpstreamFailure(`probe:${config.id}:${upstream.status}`, `Primary key probe returned HTTP ${upstream.status} (${config.name} -> ${url})`);
      } else {
        finishPrimaryProbeInconclusive(config, probeIntervalMs);
      }
      return healthy;
    } catch (error) {
      if (!downstreamAbort.signal.aborted) {
        finishPrimaryProbeInconclusive(config, probeIntervalMs);
        logUpstreamFailure(`probe:${config.id}`, `Primary key probe failed (${config.name} -> ${url})`, error);
      } else finishPrimaryProbeInconclusive(config, probeIntervalMs);
      return false;
    }
  }
  let bufferedStreamStarted = false;
  let bufferedStreamSlotAcquired = false;
  let keepaliveTimer;
  let lastError;
  let probeTried = false;
  let attemptsMade = 0;

  function startBufferedDownstream(status, headers, comment = 'buffering') {
    if (bufferedStreamStarted || res.destroyed || res.writableEnded) return;
    res.writeHead(status, headers);
    res.write(`: hot-switch ${comment}\n\n`);
    keepaliveTimer = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': hot-switch keepalive\n\n');
    }, STREAM_KEEPALIVE_INTERVAL_MS);
    keepaliveTimer.unref?.();
    bufferedStreamStarted = true;
  }

  try {
    if (streamingResponses && streamResponseMode === 'buffered') {
      const queued = runtime.activeBufferedStreams >= MAX_BUFFERED_STREAMS;
      if (queued) {
        startBufferedDownstream(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-codex-hot-switch': encodeURIComponent(active.name),
          'x-codex-hot-switch-buffered': 'true',
          'x-codex-hot-switch-queued': 'true',
          'x-codex-hot-switch-max-attempts': retryLimitLabel(maxAttempts),
        }, 'waiting-for-buffer-slot');
      }
      bufferedStreamSlotAcquired = await acquireBufferedStreamSlot(
        downstreamAbort.signal,
        totalTimeoutMs === 0
          ? STREAM_QUEUE_TIMEOUT_MS
          : Math.min(STREAM_QUEUE_TIMEOUT_MS, remainingAttemptTimeout(startedAt, totalTimeoutMs, totalTimeoutMs)),
      );
      if (!bufferedStreamSlotAcquired) {
        if (!downstreamAbort.signal.aborted && !res.destroyed && !res.writableEnded) {
          if (bufferedStreamStarted) writeStreamError(res, '等待流式处理槽位超时');
          else sendJson(res, 504, { error: { message: '等待流式处理槽位超时', type: 'hot_switch_stream_queue_timeout' } });
        }
        return;
      }
    }
    for (let attemptNumber = 1; attemptAllowed(attemptNumber, maxAttempts); attemptNumber += 1) {
      if (res.destroyed || downstreamAbort.signal.aborted || !totalTimeRemaining(startedAt, totalTimeoutMs)) break;
      attemptsMade = attemptNumber;
      timing.beginAttempt(attemptNumber);
      failureLogged = false;
      lastAttemptIsSse = false;
      const attemptLimit = retryLimitLabel(maxAttempts);
      let keyAttempt = selectKeyAttempt(active, {
        allowProbe: !probeTried && requestCanRetry,
      });
      if (keyAttempt.role === 'probe') {
        probeTried = true;
        const healthy = await probePrimary(active);
        const keys = configKeys(active);
        keyAttempt = healthy
          ? { role: 'primary', apiKey: keys.primaryApiKey }
          : { role: 'fallback', apiKey: keys.fallbackApiKey };
      }
      let upstream;
      try {
        upstream = await attempt(active, keyAttempt);
        timing.headers(upstream.status, upstream.headers.get('content-type'), upstream.headers);
      } catch (error) {
        lastError = error;
        const primaryAttempt = keyAttempt.role === 'primary' || keyAttempt.role === 'probe';
        const streamCapacityError = isKeyOrCapacityError({ message: error.message || error });
        if (primaryAttempt && streamCapacityError && !downstreamAbort.signal.aborted) {
          probeTried = true;
          markPrimaryFailure(active, error.message || error, probeIntervalMs);
        }
        recordTransportFailure(error, 'upstream', 'fetch_error');
        if (downstreamAbort.signal.aborted) return;
        if (streamCapacityError && keyAttempt.role === 'fallback') {
          clearInterval(keepaliveTimer);
          if (bufferedStreamStarted) {
            writeStreamError(res, `兜底 Key 也被上游限流，已停止重复重试: ${error.message || error}`);
          } else {
            sendJson(res, 502, { error: { message: `兜底 Key 也被上游限流，已停止重复重试: ${error.message || error}`, type: 'hot_switch_fallback_capacity' } });
          }
          return;
        }
        if (networkRetryAllowed && retryAllowedForAttempt(attemptNumber, maxAttempts) && !res.destroyed && totalTimeRemaining(startedAt, totalTimeoutMs)) {
          runtime.retries += 1;
          await wait(retryDelayWithinDeadline(delayFor(attemptNumber), startedAt, totalTimeoutMs), downstreamAbort.signal);
          continue;
        }
        if (bufferedStreamStarted) {
          clearInterval(keepaliveTimer);
          writeStreamError(res, `上游连接连续失败，已自动重试 ${Math.max(0, attemptsMade - 1)} 次`);
          return;
        }
        return sendJson(res, 502, { error: { message: `连接上游失败: ${error.message}`, type: 'hot_switch_upstream_error' } });
      }

      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      const retryableStream = streamingResponses && upstream.status >= 200 && upstream.status < 300 && contentType.includes('text/event-stream');
      lastAttemptIsSse = retryableStream;

      if (!retryableStream) {
        const primaryFailure = (keyAttempt.role === 'primary' || keyAttempt.role === 'probe') && isPrimaryFailureStatus(upstream.status);
        if (primaryFailure) {
          probeTried = true;
          logUpstreamFailure(`status:${active.id}:${keyAttempt.role}:${upstream.status}`, `Primary key returned HTTP ${upstream.status} attempt ${attemptNumber}/${attemptLimit} (${active.name} -> ${upstreamUrl})`);
          markPrimaryFailure(active, `HTTP ${upstream.status}`, probeIntervalMs);
        } else if (keyAttempt.role === 'probe') {
          if (upstream.status >= 200 && upstream.status < 300) markPrimaryHealthy(active);
          else finishPrimaryProbeInconclusive(active, probeIntervalMs);
        }
        const canFailoverCurrentRequest = Boolean(configKeys(active).fallbackApiKey)
          && (requestCanRetry || [401, 403].includes(upstream.status));
        if (primaryFailure && canFailoverCurrentRequest && retryAllowedForAttempt(attemptNumber, maxAttempts) && !res.destroyed && totalTimeRemaining(startedAt, totalTimeoutMs)) {
          await cancelResponseBody(upstream);
          attemptTimeout?.dispose();
          runtime.retries += 1;
          continue;
        }
        const fallbackKeyFailure = keyAttempt.role === 'fallback' && [401, 403, 429].includes(upstream.status);
        if (fallbackKeyFailure) {
          clearInterval(keepaliveTimer);
          let detail = `HTTP ${upstream.status}`;
          try {
            const body = await readResponseText(upstream, UPSTREAM_ERROR_RESPONSE_LIMIT_BYTES);
            const parsed = JSON.parse(body);
            detail = parsed?.error?.message || parsed?.message || detail;
          } catch {
            // Keep the HTTP status when a fallback response is not JSON.
          }
          if (bufferedStreamStarted) {
            writeStreamError(res, `兜底 Key 也被上游拒绝，已停止重复重试: ${detail}`);
          } else {
            sendJson(res, upstream.status, { error: { message: `兜底 Key 也被上游拒绝，已停止重复重试: ${detail}`, type: 'hot_switch_fallback_key_error' } });
          }
          return;
        }
        if (isTransientStatus(upstream.status) && requestCanRetry && retryAllowedForAttempt(attemptNumber, maxAttempts) && totalTimeRemaining(startedAt, totalTimeoutMs)) {
          logUpstreamFailure(`status:${active.id}:${keyAttempt.role}:${upstream.status}`, `Upstream returned retryable HTTP ${upstream.status} attempt ${attemptNumber}/${attemptLimit} (${active.name}, role=${keyAttempt.role} -> ${upstreamUrl})`);
          await cancelResponseBody(upstream);
          attemptTimeout?.dispose();
          const delay = options.retryDelay
            ? delayFor(attemptNumber)
            : retryDelayForResponse(upstream, attemptNumber);
          runtime.retries += 1;
          await wait(retryDelayWithinDeadline(delay, startedAt, totalTimeoutMs), downstreamAbort.signal);
          continue;
        }
        if (bufferedStreamStarted) {
          clearInterval(keepaliveTimer);
          let detail = `HTTP ${upstream.status}`;
          try {
            const body = await readResponseText(upstream, UPSTREAM_ERROR_RESPONSE_LIMIT_BYTES);
            const parsed = JSON.parse(body);
            detail = parsed?.error?.message || parsed?.message || detail;
          } catch {
            // Keep the HTTP status when a retry returns a non-JSON body.
          }
          writeStreamError(res, `上游重试返回非流式错误: ${detail}`);
          return;
        }
        try {
          res.writeHead(upstream.status, upstreamHeaders(upstream, active, compatibility));
          if (!upstream.body) return res.end();
          await pipeWebResponse(upstream.body, res, observeUpstreamChunk, streamHooks);
          return;
        } catch (error) {
          recordTransportFailure(error);
          if (!res.headersSent) return sendJson(res, 502, { error: { message: `转发响应失败: ${error.message}`, type: 'hot_switch_response_error' } });
          if (!res.destroyed) res.destroy();
          return;
        }
      }

      if (streamResponseMode === 'passthrough' && streamingResponses) {
        try {
          if (!res.destroyed) {
            res.writeHead(upstream.status, upstreamHeaders(upstream, active, compatibility));
            res.flushHeaders?.();
            if (upstream.body) await pipeWebResponse(upstream.body, res, observeUpstreamChunk, streamHooks);
            else res.end();
          }
        } catch (error) {
          recordTransportFailure(error);
          if (!res.destroyed) res.destroy();
        }
        return;
      }

      if (!bufferedStreamStarted) {
        startBufferedDownstream(upstream.status, upstreamHeaders(upstream, active, compatibility, {
          'x-codex-hot-switch-buffered': 'true',
          'x-codex-hot-switch-max-attempts': retryLimitLabel(maxAttempts),
        }));
      }

      try {
        const bufferedBody = upstream.body ? await bufferWebResponse(upstream.body, STREAM_BUFFER_LIMIT_BYTES, observeUpstreamChunk) : Buffer.alloc(0);
        timing.upstreamEnd();
        attemptTimeout?.dispose();
        const terminalEvent = responsesStreamTerminalEvent(bufferedBody);
        const streamError = terminalEvent === 'error' || terminalEvent === 'response.failed'
          ? responsesStreamErrorDetails(bufferedBody)
          : null;
        const keyOrCapacityError = streamError && isKeyOrCapacityError(streamError);
        const retryableStreamError = streamError && isRetryableStreamError(streamError);
        const primaryKeyAttempt = keyAttempt.role === 'primary' || keyAttempt.role === 'probe';
        if (keyOrCapacityError && primaryKeyAttempt) {
          lastError = new Error(streamError.message || `${streamError.code || 'upstream'} stream error`);
          probeTried = true;
          markPrimaryFailure(active, lastError.message, probeIntervalMs);
          logUpstreamFailure(
            `stream-error:${active.id}:${keyAttempt.role}:${streamError.code || 'unknown'}`,
            `Primary key stream error (${active.name}, role=${keyAttempt.role}): ${lastError.message}`,
          );
          if (configKeys(active).fallbackApiKey && networkRetryAllowed && retryAllowedForAttempt(attemptNumber, maxAttempts) && !res.destroyed && totalTimeRemaining(startedAt, totalTimeoutMs)) {
            runtime.retries += 1;
            res.write(`: hot-switch key-failover attempt=${attemptNumber + 1}\n\n`);
            continue;
          }
        } else if (keyOrCapacityError && keyAttempt.role === 'fallback') {
          clearInterval(keepaliveTimer);
          const detail = streamError.message || streamError.code || '兜底 Key 上游限流';
          writeStreamError(res, `兜底 Key 也被上游限流，已停止重复重试: ${detail}`);
          return;
        }
        if (retryableStreamError) {
          lastError = new Error(streamError.message || streamError.code || 'retryable upstream stream error');
          logUpstreamFailure(
            `stream-transient:${active.id}:${keyAttempt.role}:${streamError.code || 'unknown'}`,
            `Retryable upstream stream error attempt ${attemptNumber}/${attemptLimit} (${active.name}, role=${keyAttempt.role} -> ${upstreamUrl})`,
            lastError,
          );
        } else if (terminalEvent) {
          clearInterval(keepaliveTimer);
          if (!res.destroyed) res.end(bufferedBody);
          return;
        } else {
          lastError = new Error('Upstream stream ended before a terminal Responses event');
          recordTransportFailure(lastError, 'upstream', 'eof_without_terminal');
        }
      } catch (error) {
        lastError = error;
        const localBufferLimit = error.message.includes('retry buffer');
        const streamCapacityError = isKeyOrCapacityError({ message: error.message });
        if (!localBufferLimit && streamCapacityError && !downstreamAbort.signal.aborted && (keyAttempt.role === 'primary' || keyAttempt.role === 'probe')) {
          probeTried = true;
          markPrimaryFailure(active, error.message || error, probeIntervalMs);
        }
        recordTransportFailure(error, localBufferLimit ? 'local' : 'upstream', localBufferLimit ? 'buffer_limit' : 'body_error');
        await cancelResponseBody(upstream);
        attemptTimeout?.dispose();
        if (error.message.includes('retry buffer')) {
          writeStreamError(res, error.message);
          return;
        }
        if (streamCapacityError && keyAttempt.role === 'fallback') {
          clearInterval(keepaliveTimer);
          writeStreamError(res, `兜底 Key 也被上游限流，已停止重复重试: ${error.message}`);
          return;
        }
      }

      if (networkRetryAllowed && retryAllowedForAttempt(attemptNumber, maxAttempts) && !res.destroyed && totalTimeRemaining(startedAt, totalTimeoutMs)) {
        runtime.retries += 1;
        res.write(`: hot-switch retry attempt=${attemptNumber + 1}\n\n`);
        await wait(retryDelayWithinDeadline(delayFor(attemptNumber), startedAt, totalTimeoutMs), downstreamAbort.signal);
      }
    }

    if (!downstreamAbort.signal.aborted && !res.destroyed && !res.writableEnded) {
      if (bufferedStreamStarted) {
        writeStreamError(res, `上游流未完整结束，已自动重试 ${Math.max(0, attemptsMade - 1)} 次: ${lastError?.message || 'unknown error'}`);
      } else {
        sendJson(res, 504, { error: { message: `上游请求超过 ${totalTimeoutMs}ms 总时限`, type: 'hot_switch_upstream_timeout' } });
      }
    }
  } finally {
    if (timing) {
      if (!failureLogged && timing.entry.firstDisconnect) recordTransportFailure(null);
      // upstreamEnd flushes the bounded parser before EOF is classified.
      if (!failureLogged && lastAttemptIsSse && timing.entry.upstreamEndAt && !timing.entry.terminalEvent && !timing.entry.observationTruncated) {
        recordTransportFailure(null, 'upstream', 'eof_without_terminal');
      }
      timing.finish(res.statusCode >= 400 ? 'failed' : attemptTimeout?.aborted ? 'interrupted' : downstreamAbort.signal.aborted ? 'cancelled' : res.writableEnded ? 'completed' : 'interrupted');
      persist('request_end');
    }
    attemptTimeout?.dispose();
    clearInterval(keepaliveTimer);
    releaseBodyReservation(rawRequestBody);
    if (bufferedStreamSlotAcquired) releaseBufferedStreamSlot();
    runtime.activeProxyRequests = Math.max(0, runtime.activeProxyRequests - 1);
    req.off?.('aborted', abortDownstream);
    res.off?.('close', abortDownstream);
    res.off?.('finish', finishDownstream);
  }
}

function createServer() {
  const server = http.createServer(async (req, res) => {
    runtime.activeRequests += 1;
    try {
      const pathname = new URL(req.url, `http://${req.headers.host || HOST}`).pathname;
      if (pathname.startsWith('/api/')) {
        if (!managementRequestTrusted(req)) return sendJson(res, 403, { error: '不可信的管理请求来源' });
        if (!adminAuthorized(req)) return sendJson(res, 401, { error: '需要管理令牌' });
        return await api(req, res, pathname);
      }
      if (pathname === '/' || pathname === '/index.html') {
        return serveStaticAsset(req, res, INDEX_FILE, 'text/html; charset=utf-8', 'no-store');
      }
      // Browsers request this automatically; it must never hit a paid upstream.
      if (pathname === '/favicon.ico') { res.writeHead(204, SECURITY_HEADERS); return res.end(); }
      if (pathname === '/app.js' || pathname === '/styles.css') {
        const filePath = path.join(ROOT, 'public', pathname.slice(1));
        const contentType = pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8';
        return serveStaticAsset(req, res, filePath, contentType, 'no-cache');
      }
      if (pathname === '/health') {
        const store = readStore();
        return sendJson(res, 200, { ok: true, active: healthConfig(store.configs.find(c => c.id === store.activeId)), runtime: publicRuntime(true) });
      }
      if (!proxyAuthorized(req)) return sendJson(res, 401, { error: { message: '需要代理令牌', type: 'hot_switch_proxy_unauthorized' } });
      if (runtime.draining) {
        res.setHeader('retry-after', '2');
        return sendJson(res, 503, { error: { message: '服务正在安全重载，请稍后重试', type: 'hot_switch_draining' } });
      }
      if (pathname === '/claude' || pathname.startsWith('/claude/')) {
        runtime.activeProxyRequests += 1;
        try {
          return await claudeRoutes.proxyClaude(req, res, { store: claudeStore, readBody: r => readRequestBody(r, MAX_REQUEST_BODY_BYTES) });
        } finally {
          runtime.activeProxyRequests = Math.max(0, runtime.activeProxyRequests - 1);
        }
      }
      return await proxy(req, res);
    } catch (e) {
      if (res.headersSent || res.writableEnded || res.destroyed) {
        if (!res.destroyed) res.destroy();
        return;
      }
      const status = Number.isInteger(e?.statusCode) ? e.statusCode : 400;
      return sendJson(res, status, { error: e.message });
    } finally {
      runtime.activeRequests = Math.max(0, runtime.activeRequests - 1);
    }
  });
  server.on('connection', socket => {
    socket.setNoDelay(true);
  });
  server.headersTimeout = positiveInteger(process.env.SERVER_HEADERS_TIMEOUT_MS, 30_000);
  server.requestTimeout = positiveInteger(process.env.SERVER_REQUEST_TIMEOUT_MS, 0);
  server.keepAliveTimeout = positiveInteger(process.env.SERVER_KEEP_ALIVE_TIMEOUT_MS, 65_000);
  return server;
}
const server = createServer();
if (require.main === module) {
  validateStartupSecurity();
  const processRecord = (event, extra = {}) => ({ schemaVersion: 3, event, at: new Date().toISOString(),
    processPid: process.pid, parentPid: process.ppid, processStartedAt: PROCESS_STARTED_AT,
    nodeVersion: process.version, activeProxyRequests: runtime.activeProxyRequests, ...extra });
  server.listen(PORT, HOST, () => {
    diagnosticLog.write(processRecord('process_start'));
    console.log(JSON.stringify(processRecord('process_start')));
    console.log(`Codex Hot Switch: http://${HOST}:${PORT}`);
  });
  // Monitor only: do not swallow exceptions or change Node's exit behavior.
  process.on('uncaughtExceptionMonitor', error => {
    const record = processRecord('process_exception', { error: sanitizeDiagnosticError(error) });
    diagnosticLog.write(record);
    console.error(JSON.stringify(record));
  });
  process.on('exit', exitCode => {
    // Async file writes cannot be guaranteed at exit; supervisor captures this.
    console.error(JSON.stringify(processRecord('process_exit', { exitCode })));
  });
}

module.exports = {
  claudeStore,
  publicRuntime,
  publicConfig,
  normalizeBaseUrl,
  normalizeOfficialUrl,
  normalizeBalancePath,
  publicUrl,
  balanceTargetUrl,
  readResponseText,
  redactSecretsInText,
  pingUpstreamRoute,
  validateStartupSecurity,
  managementRequestTrusted,
  proxyAuthorized,
  parseBalancePayload,
  parseUsageAmountUsd,
  deriveUsagePath,
  currentUserSid,
  system32Exe,
  fetchConfigBalance,
  targetUrl,
  sanitizeResponsesBody,
  pipeWebResponse,
  isStreamingResponsesRequest,
  responsesStreamTerminalEvent,
  responsesStreamErrorDetails,
  isKeyOrCapacityError,
  bufferWebResponse,
  isTransientStatus,
  retryDelayForResponse,
  sleep,
  readRequestBody,
  sendJson,
  createServer,
  setCodexOnboardHooks,
  retryAllowed,
  proxy,
};
