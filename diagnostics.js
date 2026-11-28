const fs = require('fs');
const os = require('os');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { randomUUID } = require('crypto');
const PROCESS_STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();

// Only these public routing fields are read. Never return TOML or credentials.
function parseTomlPublic(text) {
  const sections = new Map([['', {}]]);
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) {
      section = header[1].replace(/["']/g, '');
      if (!sections.has(section)) sections.set(section, {});
      continue;
    }
    const field = line.match(/^\s*(model_provider|base_url|name|model|model_reasoning_effort|reasoning_effort|supports_websockets)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)'|(true|false))\s*(?:#.*)?$/);
    if (field) sections.get(section)[field[1]] = field[2] ?? field[3] ?? (field[4] === 'true');
  }
  return { root: sections.get(''), sections };
}

function getSectionCaseInsensitive(sections, prefix, name) {
  const expected = `${prefix}.${String(name || '')}`.toLowerCase();
  for (const [section, values] of sections.entries()) {
    if (section.toLowerCase() === expected) return values;
  }
  return {};
}

function routingFromToml(text, localUrl, profileText = '', localAliases = []) {
  const main = parseTomlPublic(text);
  const profile = profileText ? parseTomlPublic(profileText) : { root: {}, sections: new Map() };
  const root = { ...main.root, ...profile.root };
  const provider = root.model_provider || 'openai';
  const config = {
    ...getSectionCaseInsensitive(main.sections, 'model_providers', provider),
    ...getSectionCaseInsensitive(profile.sections, 'model_providers', provider),
  };
  let baseUrl = '';
  try {
    const parsed = new URL(config.base_url);
    if (['http:', 'https:'].includes(parsed.protocol)) baseUrl = parsed.origin + parsed.pathname.replace(/\/$/, '');
  } catch {}
  return { provider, name: config.name || provider, baseUrl, model: root.model || '',
    reasoningEffort: publicReasoningEffort(root.model_reasoning_effort || root.reasoning_effort),
    usesLocalProxy: Boolean(baseUrl) && [localUrl, ...localAliases].some(url => baseUrl === url.replace(/\/$/, '')),
    supportsWebsockets: config.supports_websockets === true,
    profile: profileText ? 'active' : null };
}

// These are configuration ownership checks, not service health checks. Only
// explicitly registered entries for this project's upstream port are aliases;
// an arbitrary localhost proxy must never appear as connected to this project.
function registeredRoutingAliases(localUrl, directory, dataDir, appData) {
  try {
    const local = new URL(localUrl);
    const marker = JSON.parse(fs.readFileSync(path.join(dataDir, 'local-routing.enabled'), 'utf8'));
    const entry = new URL(marker.baseUrl);
    if (marker.mode !== 'local' || Number(marker.port) !== Number(local.port) ||
        entry.protocol !== 'http:' || !['127.0.0.1', '127.0.0.2'].includes(entry.hostname) ||
        entry.pathname.replace(/\/$/, '') !== '/v1' || entry.username || entry.password || entry.search || entry.hash) return [];
    const executable = fs.readFileSync(path.join(dataDir, 'helmx.path'), 'utf8').trim();
    const pin = fs.readFileSync(path.join(dataDir, 'helmx.sha256'), 'utf8').trim();
    if (!executable || !/^[a-f0-9]{64}$/i.test(pin)) return [];
    const gui = fs.existsSync(path.join(dataDir, 'helmx.gui-managed'));
    if (gui !== (entry.hostname === '127.0.0.2')) return [];
    const aliases = [entry.origin + '/v1'];
    if (gui && appData) {
      // While the GUI owns Codex's entry, its restore point records our bridge.
      // Without that evidence a different helm-x upstream is not ours.
      try {
        const restore = routingFromToml(fs.readFileSync(path.join(directory, 'config.toml.helmx-bak'), 'utf8'), localUrl);
        const settings = JSON.parse(fs.readFileSync(path.join(appData, 'helmx.config.json'), 'utf8'));
        const port = Number(settings.listen_port);
        if (aliases.includes(restore.baseUrl) && Number.isInteger(port) && port > 0 && port <= 65535) {
          aliases.push(`http://127.0.0.1:${port}/v1`);
        }
      } catch { /* No matching GUI restore point: only the bridge is registered. */ }
    }
    return aliases;
  } catch { return []; }
}

let routingCache = null;

function fileStamp(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

function invalidateRoutingCache() {
  routingCache = null;
}

function readRouting(localUrl, options = {}) {
  try {
    const useCache = !options || Object.keys(options).length === 0;
    const directory = options.directory || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const dataDir = options.dataDir || path.join(__dirname, 'data');
    const appData = options.appData ?? process.env.APPDATA;
    const configPath = path.join(directory, 'config.toml');
    const markerPath = path.join(directory, 'active-profile.txt');
    let cacheKey = '';
    if (useCache) {
      const localMarkerPath = path.join(dataDir, 'local-routing.enabled');
      const helmxBakPath = path.join(directory, 'config.toml.helmx-bak');
      const helmxCfgPath = appData ? path.join(appData, 'helmx.config.json') : '';
      const profilesDir = path.join(directory, 'profiles');
      cacheKey = `${localUrl}\0${directory}\0${dataDir}\0${fileStamp(configPath)}\0${fileStamp(markerPath)}\0${fileStamp(profilesDir)}\0${fileStamp(localMarkerPath)}\0${fileStamp(helmxBakPath)}\0${helmxCfgPath ? fileStamp(helmxCfgPath) : ''}`;
      if (routingCache && routingCache.key === cacheKey && Date.now() - routingCache.at < 1500) {
        return { ...routingCache.value };
      }
    }
    const mainText = fs.readFileSync(configPath, 'utf8');
    let profileText = '';
    let profile = null;
    if (fs.existsSync(markerPath)) {
      const name = fs.readFileSync(markerPath, 'utf8').trim();
      if (/^[A-Za-z0-9._-]+$/.test(name)) {
        const profilePath = path.join(directory, 'profiles', `${name}.toml`);
        if (fs.existsSync(profilePath)) {
          profileText = fs.readFileSync(profilePath, 'utf8');
          profile = name;
        }
      }
    }
    const aliases = registeredRoutingAliases(localUrl, directory, dataDir, appData);
    const value = { ...routingFromToml(mainText, localUrl, profileText, aliases), profile, status: 'ok' };
    if (useCache) routingCache = { key: cacheKey, at: Date.now(), value };
    return { ...value };
  } catch {
    return { status: 'unavailable', usesLocalProxy: null };
  }
}

const recentRequests = [];

// Model identifiers are useful routing diagnostics, but they must never turn
// this endpoint into a response/content log. Keep only a short, printable
// identifier and discard all payloads after extracting it.
const MAX_MODEL_LENGTH = 160;
const MAX_MODEL_SCAN_BYTES = 128 * 1024;
const MAX_REASONING_EFFORT_LENGTH = 32;
const REASONING_HEADERS = [
  'x-codex-upstream-reasoning-effort',
  'x-upstream-reasoning-effort',
  'x-model-reasoning-effort',
  'x-reasoning-effort',
  'openai-reasoning-effort',
];
const MODEL_HEADERS = [
  'x-codex-upstream-model',
  'x-upstream-model',
  'x-routed-model',
  'x-model-used',
  'x-provider-model',
  // Cockpit's local-access gateway uses this explicit diagnostic header in
  // some compatibility paths. It is only a fallback; response.model remains
  // the canonical source when present.
  'x-local-access-model',
  'x-openai-model',
  'openai-model',
  'x-model',
];

function publicModel(value) {
  if (typeof value !== 'string') return null;
  const model = value.trim();
  if (!model || model.length > MAX_MODEL_LENGTH) return null;
  // Model names are displayed as text in the local dashboard. Exclude control
  // characters while allowing the provider's usual punctuation and Unicode.
  if (/[\u0000-\u001f\u007f]/.test(model)) return null;
  return model;
}

function modelFromValue(value) {
  return modelFromValueDetails(value)?.model || null;
}

function modelFromValueDetails(value) {
  if (!value || typeof value !== 'object') return null;
  const candidates = [
    ['response.model', value.response?.model],
    ['model', value.model],
    ['result.model', value.result?.model],
    ['data.model', value.data?.model],
    ['output.model', value.output?.model],
  ];
  for (const [location, candidate] of candidates) {
    const model = publicModel(candidate);
    if (model) return { model, location };
  }
  return null;
}

function modelFromJson(text) {
  return modelFromJsonDetails(text)?.model || null;
}

function modelFromJsonDetails(text) {
  if (!text) return null;
  if (text.length <= MAX_MODEL_SCAN_BYTES) {
    try { return modelFromValueDetails(JSON.parse(text)); } catch {}
  }
  // Long Codex histories can exceed the bounded JSON parse size. Model is a
  // small string field near the request/response envelope; scan a bounded
  // prefix without retaining or parsing the full conversation/output.
  const prefix = text.slice(0, MAX_MODEL_SCAN_BYTES);
  const match = /"model"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(prefix);
  if (!match) return null;
  try {
    const model = publicModel(JSON.parse(`"${match[1]}"`));
    return model ? { model, location: 'model' } : null;
  } catch { return null; }
}

function modelFromHeaders(headers) {
  return modelFromHeadersDetails(headers)?.model || null;
}

function modelFromHeadersDetails(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  for (const name of MODEL_HEADERS) {
    const model = publicModel(headers.get(name));
    if (model) return { model, location: name };
  }
  return null;
}

function requestModelFromBody(body) {
  if (!body) return null;
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return modelFromJson(buffer.toString('utf8', 0, Math.min(buffer.length, MAX_MODEL_SCAN_BYTES)));
}

function publicReasoningEffort(value) {
  if (typeof value !== 'string') return null;
  const effort = value.trim().toLowerCase();
  if (!effort || effort.length > MAX_REASONING_EFFORT_LENGTH || !/^[a-z0-9][a-z0-9_-]*$/.test(effort)) return null;
  return effort;
}

function reasoningEffortFromValue(value) {
  return reasoningEffortFromValueDetails(value)?.effort || null;
}

function reasoningEffortFromValueDetails(value) {
  if (!value || typeof value !== 'object') return null;
  const candidates = [
    ['response.reasoning.effort', value.response?.reasoning?.effort],
    ['reasoning.effort', value.reasoning?.effort],
    ['response.reasoning_effort', value.response?.reasoning_effort],
    ['reasoning_effort', value.reasoning_effort],
    ['response.reasoningEffort', value.response?.reasoningEffort],
    ['reasoningEffort', value.reasoningEffort],
    ['result.reasoning.effort', value.result?.reasoning?.effort],
    ['data.reasoning.effort', value.data?.reasoning?.effort],
    ['output.reasoning.effort', value.output?.reasoning?.effort],
    ['model_reasoning_effort', value.model_reasoning_effort],
  ];
  for (const [location, candidate] of candidates) {
    const effort = publicReasoningEffort(candidate);
    if (effort) return { effort, location };
  }
  return null;
}

function reasoningEffortFromJson(text) {
  return reasoningEffortFromJsonDetails(text)?.effort || null;
}

function reasoningEffortFromJsonDetails(text) {
  if (!text) return null;
  if (text.length <= MAX_MODEL_SCAN_BYTES) {
    try { return reasoningEffortFromValueDetails(JSON.parse(text)); } catch {}
  }
  const prefix = text.slice(0, MAX_MODEL_SCAN_BYTES);
  const candidates = [
    /"reasoning_effort"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(prefix),
    /"reasoningEffort"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(prefix),
    /"model_reasoning_effort"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(prefix),
    /"reasoning"\s*:\s*\{[\s\S]{0,512}?"effort"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(prefix),
  ];
  for (const match of candidates) {
    if (!match) continue;
    try {
      const effort = publicReasoningEffort(JSON.parse(`"${match[1]}"`));
      if (effort) return { effort, location: 'reasoning.effort' };
    } catch {}
  }
  return null;
}

function reasoningEffortFromHeadersDetails(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  for (const name of REASONING_HEADERS) {
    const effort = publicReasoningEffort(headers.get(name));
    if (effort) return { effort, location: name };
  }
  return null;
}

function reasoningEffortFromBody(body) {
  if (!body) return null;
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return reasoningEffortFromJson(buffer.toString('utf8', 0, Math.min(buffer.length, MAX_MODEL_SCAN_BYTES)));
}

function diagnosticSecrets(context = {}) {
  context ||= {};
  if (Array.isArray(context)) return context.filter(x => typeof x === 'string' && x).slice(0, 64);
  const route = context.route || context;
  const req = context.req || {};
  const secrets = [];
  const add = value => { if (typeof value === 'string' && value && secrets.length < 64) secrets.push(value); };
  for (const key of ['apiKey', 'primaryApiKey', 'fallbackApiKey']) add(route[key]);
  for (const key of ['authorization', 'api-key', 'x-api-key', 'cookie', 'x-hot-switch-admin-token']) {
    let value = req.headers?.[key];
    if (Array.isArray(value)) value = value.join(';');
    add(value);
    if (typeof value === 'string') {
      add(value.replace(/^Bearer\s+/i, ''));
      if (key === 'cookie') for (const part of value.split(';')) add(part.slice(part.indexOf('=') + 1).trim());
    }
  }
  for (const value of [req.url, route.baseUrl]) {
    try {
      const url = new URL(value, 'http://localhost');
      add(url.username); add(url.password);
      for (const item of url.searchParams.values()) add(item);
    } catch {}
  }
  if (Array.isArray(context.secrets)) context.secrets.forEach(add);
  return [...new Set(secrets)];
}

function containsDiagnosticSecret(value, secrets = []) {
  return secrets.some(secret => secret.length >= 4 ? value.includes(secret) : value === secret);
}

function safeDiagnosticIdentifier(value, secrets = [], maxLength = 160) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > maxLength || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(text)) return null;
  if (/sk-[A-Za-z0-9_-]+|Bearer/i.test(text) || containsDiagnosticSecret(text, secrets)) return null;
  return text;
}

// Canonical technical text only: arbitrary exceptions can embed prompts,
// credentials, URLs, request bodies, or tool output. Never retain their stack.
function sanitizeDiagnosticError(error, context = {}) {
  if (error == null) return null;
  const secrets = diagnosticSecrets(context);
  const seen = new WeakSet();
  const read = (value, key) => { try { return value?.[key]; } catch { return undefined; } };
  const safeCode = value => {
    const code = safeDiagnosticIdentifier(value, secrets, 64);
    return code && /^(?:ERR_[A-Z0-9_]+|UND_ERR_[A-Z0-9_]+|Z_[A-Z0-9_]+|E(?:CONNRESET|CONNREFUSED|CONNABORTED|PIPE|TIMEDOUT|HOSTUNREACH|NETUNREACH|AI_AGAIN|NOTFOUND)|CERT_[A-Z0-9_]+|UNABLE_TO_[A-Z0-9_]+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|stream_timeout|upstream_timeout|timeout|hot_switch_[a-z0-9_]+)$/.test(code) ? code : null;
  };
  const walk = (value, depth) => {
    if (value == null || depth > 3) return null;
    if (typeof value === 'object' || typeof value === 'function') {
      if (seen.has(value)) return null;
      seen.add(value);
    }
    const rawName = read(value, 'name');
    const name = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError', 'AggregateError', 'DOMException', 'FetchError', 'SocketError', 'SystemError'].includes(rawName) ? rawName : 'Error';
    const rawMessage = typeof value === 'string' ? value : read(value, 'message');
    const raw = typeof rawMessage === 'string' ? rawMessage.slice(0, 4096).trim() : '';
    let code = safeCode(read(value, 'code'));
    if (!code) code = safeCode(raw.match(/\b(?:UND_ERR_[A-Z0-9_]+|ERR_[A-Z0-9_]+|E(?:CONNRESET|CONNREFUSED|CONNABORTED|PIPE|TIMEDOUT|HOSTUNREACH|NETUNREACH|AI_AGAIN|NOTFOUND))\b/)?.[0]);
    let message = 'Diagnostic error details withheld';
    const exact = [
      [/^fetch failed$/i, 'fetch failed'], [/^terminated$/i, 'terminated'],
      [/^Premature close$/i, 'Premature close'], [/^other side closed$/i, 'other side closed'],
      [/^socket hang up$/i, 'socket hang up'],
      [/^(?:The |This )?operation (?:was |has been )?aborted[.!]?$/i, 'The operation was aborted'],
      [/^Downstream client disconnected$/i, 'Downstream client disconnected'],
      [/^Upstream stream ended before a terminal Responses event$/i, 'Upstream stream ended before a terminal Responses event'],
      [/^unexpected end of file$/i, 'unexpected end of file'],
      [/^incorrect header check$/i, 'incorrect header check'],
      [/^invalid distance too far back$/i, 'invalid distance too far back'],
      [/^error decoding response body$/i, 'error decoding response body'],
    ];
    for (const [pattern, canonical] of exact) if (pattern.test(raw)) { message = canonical; break; }
    for (const pattern of [/^Upstream stream idle for (\d{1,12})ms$/, /^Upstream stream exceeded (\d{1,12})ms total deadline$/, /^Upstream request exceeded (\d{1,12})ms timeout$/, /^Upstream response exceeded (\d{1,12}) byte retry buffer$/]) {
      if (pattern.test(raw) && !containsDiagnosticSecret(raw, secrets)) message = raw;
    }
    if (message === 'Diagnostic error details withheld' && code) message = 'Transport error (' + code + ')';
    if (containsDiagnosticSecret(message, secrets)) message = 'Diagnostic error details withheld';
    return { name, code, message, cause: depth < 3 ? walk(read(value, 'cause'), depth + 1) : null };
  };
  return walk(error, 0);
}

function createTiming(route, req, streamMode, requestBody) {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const secrets = diagnosticSecrets({ route, req });
  const safeError = error => sanitizeDiagnosticError(error, secrets);
  const entry = { requestId: randomUUID(), processPid: process.pid, processStartedAt: PROCESS_STARTED_AT,
    routeId: route.id, routeName: route.name, method: req.method,
    // Never retain request/response bodies, URL queries, or full headers.
    path: new URL(req.url, 'http://localhost').pathname, startedAt: new Date().toISOString(),
    streamMode, requestedModel: requestModelFromBody(requestBody), reasoningEffort: reasoningEffortFromBody(requestBody),
    upstreamModel: null, upstreamModelSource: null, upstreamModelLocation: null, upstreamModelState: 'pending',
    upstreamReasoningEffort: null, upstreamReasoningSource: null, upstreamReasoningLocation: null, upstreamReasoningState: 'pending',
    upstreamRequestId: null, upstreamBytes: 0, upstreamChunks: 0, lastUpstreamByteAt: null, lastUpstreamByteMs: null,
    upstreamEndAt: null, upstreamEndMs: null, lastSseEvent: null, terminalEvent: null, observationTruncated: false,
    firstDisconnect: null, error: null, attemptHistory: [], transportOutcome: 'in_progress',
    upstreamOutcome: 'in_progress', deliveryOutcome: 'in_progress', severity: 'info',
    downstreamFinishedAt: null, downstreamFinishedMs: null,
    prepareMs: null, upstreamHeadersMs: null, firstByteMs: null, firstTokenMs: null, totalMs: null,
    attempts: 0, status: null, outcome: 'in_progress' };
  recentRequests.unshift(entry);
  recentRequests.length = Math.min(50, recentRequests.length);
  const MAX_SSE_LINE = 64 * 1024;
  const MAX_SSE_FRAME = MAX_MODEL_SCAN_BYTES;
  const terminals = new Set(['response.completed', 'response.incomplete', 'response.failed', 'error']);
  const sourcePriority = { header: 1, body: 2, event: 3 };
  let decoder = new StringDecoder('utf8');
  let pending = '';
  let pendingTruncated = false;
  let skipLeadingLf = false;
  let sseData = '';
  let sseHasData = false;
  let sseEventName = '';
  let frameTruncated = false;
  let bodySample = '';
  let isSse = false;
  let finished = false;
  let parserEnded = false;
  const safeEvent = value => {
    const type = safeDiagnosticIdentifier(value, secrets, 128);
    return type && /^(?:response\.[a-z0-9_.-]+|error|message|ping|done)$/.test(type) ? type : null;
  };
  const setUpstreamModel = (model, source = 'body', location = null) => {
    const normalized = publicModel(model);
    if (!normalized) return;
    if (entry.upstreamModel === normalized) {
      if ((sourcePriority[source] || 0) > (sourcePriority[entry.upstreamModelSource] || 0)) {
        entry.upstreamModelSource = source; entry.upstreamModelLocation = location;
      } else { entry.upstreamModelSource ||= source; entry.upstreamModelLocation ||= location; }
      entry.upstreamModelState = 'returned'; return;
    }
    entry.upstreamModel = normalized; entry.upstreamModelSource = source;
    entry.upstreamModelLocation = location; entry.upstreamModelState = 'returned';
  };
  const setUpstreamReasoning = (effort, source = 'body', location = null) => {
    const normalized = publicReasoningEffort(effort);
    if (!normalized) return;
    if (entry.upstreamReasoningEffort === normalized) {
      if ((sourcePriority[source] || 0) > (sourcePriority[entry.upstreamReasoningSource] || 0)) {
        entry.upstreamReasoningSource = source; entry.upstreamReasoningLocation = location;
      } else { entry.upstreamReasoningSource ||= source; entry.upstreamReasoningLocation ||= location; }
      entry.upstreamReasoningState = 'returned'; return;
    }
    entry.upstreamReasoningEffort = normalized; entry.upstreamReasoningSource = source;
    entry.upstreamReasoningLocation = location; entry.upstreamReasoningState = 'returned';
  };
  const observeType = type => {
    if (!type) return;
    entry.lastSseEvent = type;
    if (terminals.has(type)) entry.terminalEvent = type;
  };
  const observeEvent = (event, eventName = '') => {
    if (!event || typeof event !== 'object') return;
    const detail = modelFromValueDetails(event);
    const reasoning = reasoningEffortFromValueDetails(event);
    const type = safeEvent(event.type) || safeEvent(eventName);
    if (detail) setUpstreamModel(detail.model, 'event', 'SSE ' + (type || 'event') + ' → ' + detail.location);
    if (reasoning) setUpstreamReasoning(reasoning.effort, 'event', 'SSE ' + (type || 'event') + ' → ' + reasoning.location);
    if (type === 'response.output_text.delta' && event.delta) entry.firstTokenMs ??= elapsed();
    observeType(type);
  };
  const firstTypeField = data => {
    // Anchored at the JSON envelope and require a field delimiter: never
    // interpret nested output strings or a partial type value as SSE type.
    const match = /^\s*\{\s*"type"\s*:\s*("(?:\\.|[^"\\])*")\s*[,}]/.exec(data);
    if (!match) return null;
    try { return safeEvent(JSON.parse(match[1])); } catch { return null; }
  };
  const flushSseData = () => {
    const data = sseData.trim();
    if (sseHasData && data && data !== '[DONE]') {
      if (!frameTruncated) {
        try { observeEvent(JSON.parse(data), sseEventName); } catch {
          // A header alone is not proof of a valid Responses terminal JSON.
          const type = safeEvent(sseEventName);
          if (type) entry.lastSseEvent = type;
        }
      } else {
        // Full JSON cannot be checked after the observation budget is hit.
        // The bounded first type field / explicit event header remain useful
        // protocol evidence, separate from downstream transport completion.
        observeType(firstTypeField(data) || safeEvent(sseEventName));
      }
    } else if (data === '[DONE]') observeType('done');
    sseData = ''; sseHasData = false; sseEventName = ''; frameTruncated = false;
  };
  const observeSseLine = (line, truncated = false) => {
    if (line === '' && !truncated) { flushSseData(); return; }
    if (line.startsWith('event:')) {
      sseEventName = truncated ? '' : safeEvent(line.slice(6).trim()) || '';
      if (truncated) entry.observationTruncated = true;
      return;
    }
    if (!line.startsWith('data:')) return;
    let data = line.slice(5);
    if (data.startsWith(' ')) data = data.slice(1);
    const addition = (sseHasData ? '\n' : '') + data;
    const remaining = Math.max(0, MAX_SSE_FRAME - sseData.length);
    sseData += addition.slice(0, remaining);
    sseHasData = true;
    if (truncated || addition.length > remaining) { frameTruncated = true; entry.observationTruncated = true; }
  };
  const appendSseLine = text => {
    const remaining = Math.max(0, MAX_SSE_LINE - pending.length);
    pending += text.slice(0, remaining);
    if (text.length > remaining) { pendingTruncated = true; entry.observationTruncated = true; }
  };
  const feedSse = text => {
    let offset = 0;
    if (skipLeadingLf && text.length) { if (text[0] === '\n') offset = 1; skipLeadingLf = false; }
    const lineBreak = /[\r\n]/g;
    while (offset < text.length) {
      lineBreak.lastIndex = offset;
      const match = lineBreak.exec(text);
      const end = match ? match.index : -1;
      if (end < 0) { appendSseLine(text.slice(offset)); break; }
      appendSseLine(text.slice(offset, end));
      observeSseLine(pending, pendingTruncated);
      pending = ''; pendingTruncated = false;
      offset = end + 1;
      if (text[end] === '\r') {
        if (text[offset] === '\n') offset += 1;
        else if (offset === text.length) skipLeadingLf = true;
      }
    }
  };
  const flushParser = () => {
    if (parserEnded) return;
    parserEnded = true;
    if (isSse) {
      feedSse(decoder.end());
      if (pending || pendingTruncated) observeSseLine(pending, pendingTruncated);
      flushSseData();
    } else if (bodySample) {
      const detail = modelFromJsonDetails(bodySample);
      const reasoning = reasoningEffortFromJsonDetails(bodySample);
      if (detail) setUpstreamModel(detail.model, 'body', 'JSON ' + detail.location);
      if (reasoning) setUpstreamReasoning(reasoning.effort, 'body', 'JSON ' + reasoning.location);
    }
    pending = ''; sseData = ''; bodySample = '';
  };
  const timing = {
    entry,
    setRequestBody(body) {
      if (finished) return;
      if (!entry.requestedModel) entry.requestedModel = requestModelFromBody(body);
      if (!entry.reasoningEffort) entry.reasoningEffort = reasoningEffortFromBody(body);
    },
    prepared() { if (!finished) entry.prepareMs = elapsed(); },
    beginAttempt(n) {
      if (finished) return entry;
      if (entry.attempts > 0 && (entry.error || entry.firstDisconnect || entry.timeoutKind || entry.status >= 400 || ['error', 'response.failed', 'response.incomplete'].includes(entry.terminalEvent) || (entry.upstreamEndAt && isSse && entry.terminalEvent !== 'response.completed'))) {
        entry.attemptHistory.push({ attempt: entry.attempts, status: entry.status,
          upstreamRequestId: entry.upstreamRequestId, upstreamBytes: entry.upstreamBytes, upstreamChunks: entry.upstreamChunks,
          lastUpstreamByteAt: entry.lastUpstreamByteAt, upstreamEndAt: entry.upstreamEndAt,
          terminalEvent: entry.terminalEvent, observationTruncated: entry.observationTruncated,
          firstDisconnect: entry.firstDisconnect, error: entry.error, timeoutKind: entry.timeoutKind || null });
        entry.attemptHistory = entry.attemptHistory.slice(-5);
      }
      entry.attempts = Number.isSafeInteger(n) && n > 0 ? n : entry.attempts + 1;
      for (const key of ['upstreamRequestId', 'lastUpstreamByteAt', 'lastUpstreamByteMs', 'upstreamEndAt', 'upstreamEndMs', 'lastSseEvent', 'terminalEvent', 'firstDisconnect', 'error', 'upstreamHeadersMs', 'status']) entry[key] = null;
      entry.upstreamBytes = 0; entry.upstreamChunks = 0; entry.observationTruncated = false;
      entry.upstreamModel = null; entry.upstreamModelSource = null; entry.upstreamModelLocation = null; entry.upstreamModelState = 'pending';
      entry.upstreamReasoningEffort = null; entry.upstreamReasoningSource = null; entry.upstreamReasoningLocation = null; entry.upstreamReasoningState = 'pending';
      delete entry.timeoutKind;
      decoder = new StringDecoder('utf8'); pending = ''; pendingTruncated = false; skipLeadingLf = false;
      sseData = ''; sseHasData = false; sseEventName = ''; frameTruncated = false; bodySample = ''; isSse = false; parserEnded = false;
      return entry;
    },
    headers(status, contentType = '', responseHeaders) {
      if (finished) return;
      entry.upstreamHeadersMs = elapsed(); entry.status = status;
      isSse = String(contentType).toLowerCase().includes('text/event-stream');
      entry.upstreamRequestId = safeDiagnosticIdentifier(responseHeaders?.get?.('x-request-id'), secrets);
      const detail = modelFromHeadersDetails(responseHeaders);
      const reasoning = reasoningEffortFromHeadersDetails(responseHeaders);
      if (detail) setUpstreamModel(detail.model, 'header', '响应头 ' + detail.location);
      if (reasoning) setUpstreamReasoning(reasoning.effort, 'header', '响应头 ' + reasoning.location);
    },
    chunk(chunk) {
      if (finished || parserEnded || !chunk?.length) return;
      const bytes = Buffer.from(chunk);
      entry.upstreamBytes += bytes.length; entry.upstreamChunks += 1;
      entry.lastUpstreamByteAt = new Date().toISOString(); entry.lastUpstreamByteMs = elapsed();
      entry.firstByteMs ??= entry.lastUpstreamByteMs;
      const text = decoder.write(bytes);
      if (isSse) { feedSse(text); return; }
      const remaining = Math.max(0, MAX_MODEL_SCAN_BYTES - bodySample.length);
      bodySample += text.slice(0, remaining);
      if (text.length > remaining) entry.observationTruncated = true;
      const detail = modelFromJsonDetails(bodySample);
      const reasoning = reasoningEffortFromJsonDetails(bodySample);
      if (detail) setUpstreamModel(detail.model, 'body', 'JSON ' + detail.location);
      if (reasoning) setUpstreamReasoning(reasoning.effort, 'body', 'JSON ' + reasoning.location);
    },
    recordError(error) {
      if (!finished && error != null) entry.error = safeError(error);
      return entry.error;
    },
    disconnect(side, event, error) {
      if (finished || entry.firstDisconnect) return entry.firstDisconnect;
      const safeSide = ['upstream', 'downstream', 'local_timeout', 'local', 'unknown'].includes(side) ? side : 'unknown';
      const safeName = safeDiagnosticIdentifier(event, secrets, 64);
      entry.firstDisconnect = { side: safeSide, event: safeName || 'unknown', attempt: entry.attempts,
        at: new Date().toISOString(), elapsedMs: elapsed(), error: safeError(error) };
      if (error != null && !entry.error) entry.error = entry.firstDisconnect.error;
      return entry.firstDisconnect;
    },
    upstreamEnd() {
      if (finished || entry.upstreamEndAt) return entry;
      entry.upstreamEndAt = new Date().toISOString(); entry.upstreamEndMs = elapsed();
      flushParser();
      return entry;
    },
    downstreamFinished() {
      if (finished || entry.downstreamFinishedAt) return entry;
      entry.downstreamFinishedAt = new Date().toISOString(); entry.downstreamFinishedMs = elapsed();
      return entry;
    },
    finish(outcome) {
      if (finished) return entry;
      flushParser(); finished = true;
      entry.totalMs = elapsed();
      entry.transportOutcome = ['completed', 'failed', 'cancelled', 'interrupted', 'incomplete', 'unknown'].includes(outcome) ? outcome : 'unknown';
      entry.deliveryOutcome = entry.downstreamFinishedAt || entry.transportOutcome === 'completed'
        ? 'finished'
        : entry.firstDisconnect?.side === 'downstream' || entry.transportOutcome === 'cancelled'
          ? 'client_closed'
          : entry.transportOutcome;
      if (entry.status >= 400 || entry.terminalEvent === 'response.failed' || entry.terminalEvent === 'error') {
        entry.upstreamOutcome = 'failed';
      } else if (entry.terminalEvent === 'response.completed') {
        entry.upstreamOutcome = 'completed';
      } else if (entry.terminalEvent === 'response.incomplete') {
        entry.upstreamOutcome = 'incomplete';
      } else if (isSse && /\/responses$/.test(entry.path)) {
        entry.upstreamOutcome = entry.transportOutcome === 'in_progress'
          ? 'in_progress'
          : entry.observationTruncated ? 'unknown' : 'interrupted';
      } else {
        entry.upstreamOutcome = entry.transportOutcome;
      }
      // `outcome` remains the concise request result consumed by older clients.
      // Delivery certainty is now independent in `deliveryOutcome`.
      entry.outcome = entry.upstreamOutcome;
      entry.severity = entry.upstreamOutcome === 'failed' || entry.firstDisconnect?.side === 'local_timeout'
        || (entry.firstDisconnect?.side === 'upstream' && entry.upstreamOutcome !== 'completed')
        ? 'error'
        : ['incomplete', 'interrupted', 'unknown'].includes(entry.upstreamOutcome) ? 'warning' : 'info';
      if (entry.upstreamModelState !== 'returned') entry.upstreamModelState = entry.upstreamOutcome === 'completed' ? 'not_provided' : 'not_observed';
      if (entry.upstreamReasoningState !== 'returned') entry.upstreamReasoningState = entry.upstreamOutcome === 'completed' ? 'not_provided' : 'not_observed';
      return entry;
    },
  };
  return timing;
}

module.exports = {
  PROCESS_STARTED_AT,
  sanitizeDiagnosticError,
  routingFromToml,
  readRouting,
  invalidateRoutingCache,
  createTiming,
  recentRequests,
  requestModelFromBody,
  reasoningEffortFromBody,
  reasoningEffortFromJson,
  reasoningEffortFromJsonDetails,
  modelFromJson,
};
