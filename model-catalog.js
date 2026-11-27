'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_CATALOG = 'cockpit-model-catalog.json';
const MAX_IMPORT_COUNT = 500;
// Required by the current Codex catalog parser, as verified with app-server.
// Other capability claims are not imported from an unrelated model.
const REQUIRED_MODEL_FIELDS = [
  'supported_reasoning_levels', 'shell_type', 'supported_in_api',
  'support_verbosity', 'truncation_policy', 'experimental_supported_tools',
];
// Only this exact API model has verified reasoning efforts. A relay's /models
// response alone does not establish capabilities for aliases or other IDs.
const GPT_6_1_SOL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

class ModelCatalogError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ModelCatalogError';
    this.statusCode = statusCode;
  }
}

function codexHome(options = {}) {
  return path.resolve(options.codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function configuredCatalogName(configText) {
  let inTopLevel = true;
  for (const line of configText.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inTopLevel = false;
    if (!inTopLevel) continue;
    const match = line.match(/^\s*model_catalog_json\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')\s*(?:#.*)?$/);
    if (!match) continue;
    try {
      return match[1].startsWith('"') ? JSON.parse(match[1]) : match[1].slice(1, -1);
    } catch {
      throw new ModelCatalogError('Codex 模型目录配置路径无效', 422);
    }
  }
  return DEFAULT_CATALOG;
}

function resolveCatalogPath(options = {}) {
  if (options.catalogPath) return path.resolve(options.catalogPath);
  const home = codexHome(options);
  const configPath = path.join(home, 'config.toml');
  const name = fs.existsSync(configPath)
    ? configuredCatalogName(fs.readFileSync(configPath, 'utf8'))
    : DEFAULT_CATALOG;
  if (typeof name !== 'string' || !name.trim()) throw new ModelCatalogError('Codex 模型目录配置路径为空', 422);
  return path.resolve(home, name);
}

function readCatalog(catalogPath) {
  let source;
  try { source = fs.readFileSync(catalogPath, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') throw new ModelCatalogError(`Codex 模型目录不存在：${catalogPath}`, 404);
    throw error;
  }
  let catalog;
  try { catalog = JSON.parse(source); }
  catch { throw new ModelCatalogError(`Codex 模型目录不是有效 JSON：${catalogPath}`, 422); }
  if (!catalog || !Array.isArray(catalog.models)) {
    throw new ModelCatalogError(`Codex 模型目录缺少 models 数组：${catalogPath}`, 422);
  }
  return { catalog, source };
}

function readCatalogModelIds(options = {}) {
  const catalogPath = resolveCatalogPath(options);
  const { catalog } = readCatalog(catalogPath);
  return [...new Set(catalog.models.filter(model => model?.visibility !== 'hide')
    .map(model => model?.slug).filter(slug => typeof slug === 'string' && slug))];
}

function normalizeModelIds(models) {
  if (!Array.isArray(models) || models.length > MAX_IMPORT_COUNT) {
    throw new ModelCatalogError(`请选择不超过 ${MAX_IMPORT_COUNT} 个模型`, 400);
  }
  const ids = [];
  const seen = new Set();
  for (const value of models) {
    const id = typeof value === 'string' ? value : value?.id;
    if (typeof id !== 'string' || id !== id.trim() || !id || id.length > 256 || /[\s\u0000-\u001f\u007f]/.test(id)) {
      throw new ModelCatalogError('模型 ID 无效', 400);
    }
    if (!seen.has(id)) { seen.add(id); ids.push(id); }
  }
  return ids;
}

function selectTemplate(models, id) {
  const visible = models.filter(model => model && typeof model.slug === 'string' && model.visibility !== 'hide');
  if (!visible.length) throw new ModelCatalogError('模型目录中没有可用模板，无法生成新条目', 422);
  const family = id.split(/[-._/]/).filter(Boolean);
  return visible.map(model => {
    const parts = model.slug.split(/[-._/]/).filter(Boolean);
    let shared = 0;
    while (shared < Math.min(family.length, parts.length) && family[shared].toLowerCase() === parts[shared].toLowerCase()) shared++;
    return { model, shared, preferred: model.slug === 'gpt-6-sol' ? 1 : 0 };
  }).sort((a, b) => b.shared - a.shared || b.preferred - a.preferred || (a.model.priority ?? 99) - (b.model.priority ?? 99))[0].model;
}

function createCatalogEntry(id, template, priority) {
  const entry = {};
  for (const field of REQUIRED_MODEL_FIELDS) {
    if (Object.hasOwn(template, field)) entry[field] = structuredClone(template[field]);
  }
  // The official model page documents exactly these five efforts for
  // gpt-6.1-sol; aliases and otherwise unknown IDs stay on medium only.
  entry.supported_reasoning_levels = id === 'gpt-6.1-sol'
    ? GPT_6_1_SOL_EFFORTS.map(effort => ({ effort, description: effort === 'medium' ? 'Default' : effort }))
    : [{ effort: 'medium', description: 'Default' }];
  entry.default_reasoning_level = 'medium';
  entry.experimental_supported_tools = [];
  entry.support_verbosity = false;
  // The parser requires either base_instructions or an instructions template.
  // A neutral prompt avoids copying a different model's vendor-specific text.
  entry.base_instructions = 'You are Codex, an AI coding assistant.';
  entry.slug = id;
  entry.display_name = id;
  entry.description = id;
  entry.visibility = 'list';
  entry.priority = priority;
  return entry;
}

function writeAtomicallyWithBackup(catalogPath, before, after) {
  const backupPath = `${catalogPath}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}.json`;
  const tempPath = `${catalogPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const mode = fs.statSync(catalogPath).mode;
  try {
    fs.writeFileSync(backupPath, before, { flag: 'wx', mode });
    fs.writeFileSync(tempPath, after, { flag: 'wx', mode });
    fs.renameSync(tempPath, catalogPath);
    return backupPath;
  } finally {
    try { fs.unlinkSync(tempPath); } catch {}
  }
}

function importModels(models, options = {}) {
  const ids = normalizeModelIds(models);
  const catalogPath = resolveCatalogPath(options);
  const { catalog, source } = readCatalog(catalogPath);
  const existing = new Map(catalog.models.filter(model => typeof model?.slug === 'string').map(model => [model.slug, model]));
  const added = [];
  const unhidden = [];
  const skipped = [];
  let priority = Math.max(0, ...catalog.models.filter(model => model?.visibility !== 'hide').map(model => Number(model?.priority) || 0));
  for (const id of ids) {
    if (existing.has(id)) {
      const model = existing.get(id);
      if (model.visibility === 'hide') { model.visibility = 'list'; model.priority = ++priority; unhidden.push(id); }
      else skipped.push(id);
      continue;
    }
    const template = selectTemplate(catalog.models, id);
    const model = createCatalogEntry(id, template, ++priority);
    catalog.models.push(model);
    existing.set(id, model);
    added.push(id);
  }
  if (!added.length && !unhidden.length) return { added, unhidden, skipped, total: catalog.models.length, catalogPath };
  const after = `${JSON.stringify(catalog, null, 2)}\n`;
  const backupPath = writeAtomicallyWithBackup(catalogPath, source, after);
  return { added, unhidden, skipped, total: catalog.models.length, backupPath, catalogPath };
}

module.exports = { ModelCatalogError, resolveCatalogPath, readCatalogModelIds, importModels };
