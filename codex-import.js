'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

function maskSecret(value) {
  const key = String(value || '');
  if (!key) return '';
  if (key.length <= 10) return `${key.slice(0, 2)}••••${key.slice(-2)}`;
  return `${key.slice(0, 5)}••••${key.slice(-4)}`;
}

function unquoteTomlString(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return '';
}

function normalizeHttpUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return '';
  if (parsed.username || parsed.password || parsed.hash) return '';
  return parsed.toString().replace(/\/+$/, '');
}

function isOfficialOpenAiUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return false;
  }
}

function isLocalSelfUrl(url, localPort = 17890, extraLocalUrls = []) {
  const normalized = normalizeHttpUrl(url).toLowerCase();
  if (!normalized) return true;
  const blocked = new Set([
    `http://127.0.0.1:${localPort}`,
    `http://127.0.0.1:${localPort}/v1`,
    `http://localhost:${localPort}`,
    `http://localhost:${localPort}/v1`,
    `http://[::1]:${localPort}`,
    `http://[::1]:${localPort}/v1`,
    'http://127.0.0.2:17891',
    'http://127.0.0.2:17891/v1',
    ...extraLocalUrls.map(item => normalizeHttpUrl(item).toLowerCase()).filter(Boolean),
  ]);
  if (blocked.has(normalized)) return true;
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && port === Number(localPort)) {
      return true;
    }
    if (host === '127.0.0.2' && port === 17891) return true;
  } catch {
    return true;
  }
  return false;
}

function parseCodexTomlProviders(text) {
  const root = {};
  const providers = new Map();
  let inTopLevel = true;
  let currentProvider = null;

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const headerMatch = rawLine.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (headerMatch) {
      inTopLevel = false;
      currentProvider = null;
      const section = headerMatch[1].trim();
      const providerMatch = section.match(/^model_providers\.(?:"((?:\\.|[^"\\])+)"|'([^']+)'|([A-Za-z0-9._-]+))$/);
      if (providerMatch) {
        const id = providerMatch[1]
          ? unquoteTomlString(`"${providerMatch[1]}"`)
          : (providerMatch[2] || providerMatch[3] || '');
        if (id) {
          if (!providers.has(id)) providers.set(id, { id });
          currentProvider = providers.get(id);
        }
      }
      continue;
    }

    const kvMatch = rawLine.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*("(?:\\.|[^"\\])*"|'[^']*'|true|false)\s*(?:#.*)?$/);
    if (!kvMatch) continue;
    const [, key, rawValue] = kvMatch;
    const value = rawValue === 'true' ? true : rawValue === 'false' ? false : unquoteTomlString(rawValue);

    if (inTopLevel) {
      root[key] = value;
    } else if (currentProvider) {
      currentProvider[key] = value;
    }
  }

  return { root, providers };
}

function findProviderCaseInsensitive(providers, id) {
  const target = String(id || '').toLowerCase();
  for (const [key, value] of providers.entries()) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

function defaultWindowsUserEnvReader(varName) {
  if (process.platform !== 'win32' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(varName || ''))) return '';
  const regExe = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'reg.exe');
  if (!fs.existsSync(regExe)) return '';
  for (const hive of ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']) {
    try {
      const res = spawnSync(regExe, ['query', hive, '/v', varName], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2000,
      });
      if (res.status !== 0 || !res.stdout) continue;
      for (const line of res.stdout.split(/\r?\n/)) {
        const match = line.match(new RegExp(`^\\s*${varName}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, 'i'));
        if (match && match[1].trim()) return match[1].trim();
      }
    } catch {
      // Best-effort registry lookup only.
    }
  }
  return '';
}

function readAuthJson(codexHome) {
  const authPath = path.join(codexHome, 'auth.json');
  if (!fs.existsSync(authPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function resolveCandidateApiKey(providerBlock, { authJson, env, readUserEnv }) {
  const directBearer = String(providerBlock?.experimental_bearer_token || '').trim();
  if (directBearer) return { apiKey: directBearer, keySource: 'experimental_bearer_token' };

  const envKey = String(providerBlock?.env_key || '').trim();
  if (envKey && /^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) {
    const fromEnv = String(env?.[envKey] || '').trim();
    if (fromEnv) return { apiKey: fromEnv, keySource: `env:${envKey}` };
    const fromAuthNamed = String(authJson?.[envKey] || '').trim();
    if (fromAuthNamed) return { apiKey: fromAuthNamed, keySource: `auth.json:${envKey}` };
    const fromUserEnv = String(readUserEnv(envKey) || '').trim();
    if (fromUserEnv) return { apiKey: fromUserEnv, keySource: `registry:${envKey}` };
  }

  for (const field of ['OPENAI_API_KEY', 'openai_api_key', 'api_key', 'apiKey']) {
    const val = String(authJson?.[field] || '').trim();
    if (val) return { apiKey: val, keySource: `auth.json:${field}` };
  }

  const envOpenAi = String(env?.OPENAI_API_KEY || '').trim() || String(readUserEnv('OPENAI_API_KEY') || '').trim();
  if (envOpenAi) return { apiKey: envOpenAi, keySource: 'env:OPENAI_API_KEY' };

  if (providerBlock?.requires_openai_auth === false) {
    return { apiKey: 'local-gateway-no-auth', keySource: 'keyless_provider' };
  }

  return { apiKey: '', keySource: 'missing' };
}

function isLoopbackUrl(url) {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || host.startsWith('127.');
  } catch {
    return false;
  }
}

function deriveRouteName(providerId, providerBlock, baseUrl) {
  let hostname = '';
  try {
    const parsed = new URL(baseUrl);
    hostname = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {}
  const explicitName = String(providerBlock?.name || '').trim();
  if (explicitName && !/^(openai|custom)$/i.test(explicitName)) return explicitName.slice(0, 120);
  const id = String(providerId || '').trim();
  if (id && !/^(openai|custom)$/i.test(id)) {
    return (hostname ? `${id} · ${hostname}` : id).slice(0, 120);
  }
  return (hostname || 'Codex 导入线路').slice(0, 120);
}

function collectProvidersFromTexts(mainText, profileText, sourceLabel, options) {
  const { localPort, localUrls, authJson, env, readUserEnv } = options;
  const main = parseCodexTomlProviders(mainText);
  const profile = profileText ? parseCodexTomlProviders(profileText) : { root: {}, providers: new Map() };

  const activeProviderId = String(profile.root.model_provider || main.root.model_provider || 'openai').trim();
  const allIds = [];
  const seenLower = new Set();
  const pushId = id => {
    const clean = String(id || '').trim();
    if (!clean || seenLower.has(clean.toLowerCase())) return;
    seenLower.add(clean.toLowerCase());
    allIds.push(clean);
  };

  pushId(activeProviderId);
  for (const key of profile.providers.keys()) pushId(key);
  for (const key of main.providers.keys()) pushId(key);

  const candidates = [];
  for (const id of allIds) {
    const merged = {
      ...(findProviderCaseInsensitive(main.providers, id) || {}),
      ...(findProviderCaseInsensitive(profile.providers, id) || {}),
    };
    const rawUrl = merged.base_url || (id.toLowerCase() === activeProviderId.toLowerCase() ? (profile.root.openai_base_url || main.root.openai_base_url) : '');
    const baseUrl = normalizeHttpUrl(rawUrl);
    if (!baseUrl || isLocalSelfUrl(baseUrl, localPort, localUrls)) continue;

    const { apiKey, keySource } = resolveCandidateApiKey(merged, { authJson, env, readUserEnv });
    const isActive = id.toLowerCase() === activeProviderId.toLowerCase();
    const official = isOfficialOpenAiUrl(baseUrl);
    candidates.push({
      provider: id,
      name: deriveRouteName(id, merged, baseUrl),
      baseUrl,
      apiKey,
      keySource,
      hasApiKey: Boolean(apiKey),
      requiresOpenaiAuth: merged.requires_openai_auth !== false,
      isActiveProvider: isActive,
      isOfficialOpenAi: official,
      source: sourceLabel,
    });
  }

  // Sort: active external provider first, then non-loopback remote relays, then loopback gateways, then official OpenAI.
  candidates.sort((a, b) => {
    if (a.isOfficialOpenAi !== b.isOfficialOpenAi) return Number(a.isOfficialOpenAi) - Number(b.isOfficialOpenAi);
    if (a.isActiveProvider !== b.isActiveProvider) return Number(b.isActiveProvider) - Number(a.isActiveProvider);
    const aLoop = isLoopbackUrl(a.baseUrl);
    const bLoop = isLoopbackUrl(b.baseUrl);
    if (aLoop !== bLoop) return Number(aLoop) - Number(bLoop);
    if (a.hasApiKey !== b.hasApiKey) return Number(b.hasApiKey) - Number(a.hasApiKey);
    return 0;
  });

  return candidates;
}

function readLatestBackupCandidates(backupDir, options) {
  if (!backupDir || !fs.existsSync(backupDir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(backupDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }

  for (const folder of entries.slice(0, 10)) {
    const dir = path.join(backupDir, folder);
    const configCandidate = fs.existsSync(path.join(dir, 'config.toml'))
      ? path.join(dir, 'config.toml')
      : fs.existsSync(path.join(dir, 'config.toml.before'))
        ? path.join(dir, 'config.toml.before')
        : null;
    if (!configCandidate) continue;
    try {
      const mainText = fs.readFileSync(configCandidate, 'utf8');
      let profileText = '';
      for (const file of fs.readdirSync(dir)) {
        if (file !== 'config.toml' && file !== 'config.toml.before' && (file.endsWith('.toml') || file.endsWith('.toml.before'))) {
          profileText = fs.readFileSync(path.join(dir, file), 'utf8');
          break;
        }
      }
      const found = collectProvidersFromTexts(mainText, profileText, `backup:${folder}`, options)
        .filter(item => !item.isOfficialOpenAi);
      if (found.length) return found;
    } catch {
      continue;
    }
  }
  return [];
}

function detectCodexRelays(options = {}) {
  const codexHome = path.resolve(options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const localPort = Number(options.localPort || 17890);
  const localUrls = Array.isArray(options.localUrls) ? options.localUrls : [];
  const env = options.env || process.env;
  const readUserEnv = typeof options.readUserEnv === 'function' ? options.readUserEnv : defaultWindowsUserEnvReader;
  const authJson = readAuthJson(codexHome);

  const configPath = path.join(codexHome, 'config.toml');
  const mainText = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  let profileText = '';
  let activeProfile = null;
  const markerPath = path.join(codexHome, 'active-profile.txt');
  if (fs.existsSync(markerPath)) {
    const profileName = fs.readFileSync(markerPath, 'utf8').trim();
    if (/^[A-Za-z0-9._-]+$/.test(profileName)) {
      const profilePath = path.join(codexHome, 'profiles', `${profileName}.toml`);
      if (fs.existsSync(profilePath)) {
        profileText = fs.readFileSync(profilePath, 'utf8');
        activeProfile = profileName;
      }
    }
  }

  const shared = { localPort, localUrls, authJson, env, readUserEnv };
  let candidates = collectProvidersFromTexts(mainText, profileText, activeProfile ? `profile:${activeProfile}` : 'config.toml', shared);

  // Also discover relays defined in inactive profiles (~/.codex/profiles/*.toml) so multi-profile users can import all relays at once.
  const profilesDir = path.join(codexHome, 'profiles');
  if (fs.existsSync(profilesDir)) {
    try {
      const profileFiles = fs.readdirSync(profilesDir)
        .filter(name => name.toLowerCase().endsWith('.toml'))
        .sort();
      for (const file of profileFiles) {
        const profileName = file.slice(0, -5);
        if (activeProfile && profileName.toLowerCase() === activeProfile.toLowerCase()) continue;
        try {
          const extraText = fs.readFileSync(path.join(profilesDir, file), 'utf8');
          const extraFound = collectProvidersFromTexts('', extraText, `profile:${profileName}`, shared)
            .filter(item => !item.isOfficialOpenAi)
            .map(item => ({ ...item, isActiveProvider: false }));
          candidates.push(...extraFound);
        } catch {
          // Ignore malformed secondary profile files.
        }
      }
    } catch {
      // Ignore unreadable profiles directory.
    }
  }

  if (!candidates.some(item => !item.isOfficialOpenAi) && options.allowBackupFallback && options.backupDir) {
    const backupCandidates = readLatestBackupCandidates(options.backupDir, shared);
    if (backupCandidates.length) {
      candidates = [...backupCandidates, ...candidates];
    }
  }

  // Deduplicate by normalized baseUrl.
  const deduped = [];
  const seenUrls = new Set();
  for (const item of candidates) {
    const key = item.baseUrl.toLowerCase();
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    deduped.push(item);
  }

  return {
    codexHome,
    configExists: Boolean(mainText),
    activeProfile,
    primary: deduped[0] || null,
    candidates: deduped,
  };
}

function publicCandidate(candidate, configs = []) {
  if (!candidate) return null;
  const existing = configs.find(item => normalizeHttpUrl(item.baseUrl).toLowerCase() === candidate.baseUrl.toLowerCase());
  return {
    provider: candidate.provider,
    name: candidate.name,
    baseUrl: candidate.baseUrl,
    hasApiKey: candidate.hasApiKey,
    keyPreview: maskSecret(candidate.apiKey),
    keySource: candidate.keySource,
    requiresOpenaiAuth: candidate.requiresOpenaiAuth,
    isActiveProvider: candidate.isActiveProvider,
    isOfficialOpenAi: candidate.isOfficialOpenAi,
    source: candidate.source,
    alreadyImported: Boolean(existing),
    existingRouteId: existing?.id || null,
  };
}

function publicCodexDetection(detection, store = { configs: [] }) {
  const configs = Array.isArray(store?.configs) ? store.configs : [];
  return {
    configExists: detection.configExists,
    activeProfile: detection.activeProfile,
    primary: publicCandidate(detection.primary, configs),
    candidates: detection.candidates.map(item => publicCandidate(item, configs)),
  };
}

function upsertRelayIntoStore(store, candidate, { normalizeBaseUrl, overrideName, overrideApiKey } = {}) {
  const normalize = typeof normalizeBaseUrl === 'function' ? normalizeBaseUrl : normalizeHttpUrl;
  const baseUrl = normalize(candidate.baseUrl);
  if (!baseUrl) throw new Error('检测到的中转站 URL 无效');
  const apiKey = String(overrideApiKey || candidate.apiKey || '').trim();
  if (!apiKey) {
    const err = new Error('检测到中转站 URL，但未在 ~/.codex/auth.json 或环境变量中找到 API Key');
    err.code = 'API_KEY_REQUIRED';
    throw err;
  }
  const name = String(overrideName || candidate.name || 'Codex 导入线路').trim().slice(0, 120);
  const existing = store.configs.find(item => normalize(item.baseUrl).toLowerCase() === baseUrl.toLowerCase());
  if (existing) {
    if (apiKey !== 'local-gateway-no-auth') {
      existing.apiKey = apiKey;
    }
    if (overrideName && String(overrideName).trim()) {
      existing.name = name;
    }
    store.activeId = existing.id;
    return { action: 'updated', route: existing };
  }

  const created = {
    id: crypto.randomUUID(),
    name,
    baseUrl,
    apiKey,
    createdAt: new Date().toISOString(),
  };
  store.configs.push(created);
  store.activeId = created.id;
  return { action: 'imported', route: created };
}

module.exports = {
  parseCodexTomlProviders,
  isLocalSelfUrl,
  detectCodexRelays,
  publicCodexDetection,
  upsertRelayIntoStore,
};
