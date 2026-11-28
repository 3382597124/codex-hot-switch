'use strict';
const $ = id => document.getElementById(id);
const state = { configs: [], activeId: null, balances: new Map(), pending: new Map(), pings: new Map(), pinging: new Set(), filter: 'all', sort: 'default', diagnostics: null, detailId: null };
const routeModelState = { routeId: null, models: [], selected: new Set(), loaded: false, importEnabled: false, importAvailable: true, catalogError: '', busy: false, busyKind: '', error: '', protocol: '', elapsedMs: null, generation: 0 };
let toastTimer, renderFrame, balanceBatch, diagnosticsTask, switchBusy = false, statusEndpoint = 'unknown';
let diagnosticsGeneration = 0, switchTargetId = null, switchConnectLocal = false;
let configSignature = '', routingSignature = '', requestSignature = '', statusRequestMarker = '', lastBalanceRefreshAt = 0, detailReturnRouteId = '';
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const time = value => value ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : '';
const duration = value => value == null ? '—' : value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(2)} s`;
const outcome = value => ({ in_progress: '进行中', completed: '完成', failed: '失败', cancelled: '已取消', interrupted: '中断', incomplete: '未完整', unknown: '观测不完整 / 未知' }[value] || value || '未记录');
const deliveryOutcome = value => ({ in_progress: '传输中', finished: '已完整提交', client_closed: '客户端已关闭', completed: '已完成', failed: '传输失败', cancelled: '客户端已关闭', interrupted: '传输中断', incomplete: '传输未完整', unknown: '传输状态未知' }[value] || value || '未记录');
const disconnectSideLabels = { upstream: '上游连接', downstream: '本地客户端', local_timeout: '本地超时', local: '本地处理', unknown: '方向未明' };
const diagnosticValue = value => value == null || value === '' ? '未记录' : String(value);
const diagnosticCount = value => Number.isFinite(Number(value)) && value != null ? Number(value) : null;
const diagnosticDate = value => { const date = value ? new Date(value) : null; return date && Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : '未记录'; };
function diagnosticSummary(request) {
  if (!request) return '暂无请求诊断';
  if (request.upstreamOutcome === 'completed' && request.deliveryOutcome === 'client_closed') return '上游生成已完成 · 客户端随后关闭连接';
  const first = request.firstDisconnect;
  if (first) return `先观察到：${disconnectSideLabels[first.side] || disconnectSideLabels.unknown} · ${diagnosticValue(first.event)}`;
  if (!request.requestId) return '旧版记录：未提供断流诊断字段';
  if (request.outcome === 'cancelled') return '请求已取消；不计为上游故障';
  if (request.outcome === 'in_progress') return '请求进行中；尚未观察到断开';
  if (request.outcome === 'unknown') return '观测不完整 / 未知；不能据此判定故障';
  return '未记录到断开先后；查看传输与终止事件';
}
function diagnosticErrorText(error, depth = 0) {
  if (!error || depth > 3) return '';
  if (typeof error !== 'object') return String(error);
  const own = [error.name, error.code, error.message].filter(value => value != null && value !== '').map(String).join(' · ');
  const cause = diagnosticErrorText(error.cause, depth + 1);
  return [own, cause ? `cause: ${cause}` : ''].filter(Boolean).join(String.fromCharCode(10));
}
function diagnosticErrorHasCode(error, code, depth = 0) {
  if (!error || typeof error !== 'object' || depth > 3) return false;
  return error.code === code || diagnosticErrorHasCode(error.cause, code, depth + 1);
}
function isExpectedClientClosePropagation(observation, error) {
  return observation?.side === 'downstream' && observation?.event === 'client_close'
    && diagnosticErrorHasCode(error, 'ERR_STREAM_PREMATURE_CLOSE');
}
function diagnosticElement(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = String(text);
  if (className) element.className = className;
  return element;
}
function appendDiagnosticField(list, label, value) {
  const row = diagnosticElement('div');
  row.append(diagnosticElement('dt', label), diagnosticElement('dd', diagnosticValue(value)));
  list.append(row);
}
function renderDiagnosticDetails(request, { latest = false, open = false } = {}) {
  const details = diagnosticElement('details', null, `request-diagnostics${latest ? ' latest-diagnostics' : ''}`);
  details.dataset.requestDiagnostic = String(request?.requestId || request?.startedAt || 'legacy');
  details.open = open;
  details.append(diagnosticElement('summary', latest ? diagnosticSummary(request) : '断流诊断'));
  const body = diagnosticElement('div', null, 'diagnostic-body');
  if (!request?.requestId) {
    body.append(diagnosticElement('p', '此记录未提供新版诊断字段；服务更新生效后的新请求才会记录，不从缺失字段推断断流原因。', 'small muted'));
    details.append(body);
    return details;
  }
  if (!latest) body.append(diagnosticElement('p', diagnosticSummary(request), 'diagnostic-observation'));
  const list = diagnosticElement('dl', null, 'diagnostic-fields');
  appendDiagnosticField(list, '内部请求 ID', request.requestId);
  appendDiagnosticField(list, '进程 PID / 启动时间', `${diagnosticValue(request.processPid)} / ${diagnosticDate(request.processStartedAt)}`);
  appendDiagnosticField(list, '上游请求 ID', request.upstreamRequestId);
  appendDiagnosticField(list, '上游已接收', `${diagnosticValue(diagnosticCount(request.upstreamBytes))} bytes / ${diagnosticValue(diagnosticCount(request.upstreamChunks))} chunks`);
  appendDiagnosticField(list, '最后上游字节', `${diagnosticDate(request.lastUpstreamByteAt)} · 起始后 ${duration(request.lastUpstreamByteMs)}`);
  appendDiagnosticField(list, '上游流结束', `${diagnosticDate(request.upstreamEndAt)} · 起始后 ${duration(request.upstreamEndMs)}`);
  appendDiagnosticField(list, '最后 SSE 事件 / 终止事件', `${diagnosticValue(request.lastSseEvent)} / ${diagnosticValue(request.terminalEvent)}`);
  appendDiagnosticField(list, '上游生成结果', outcome(request.upstreamOutcome || request.outcome));
  appendDiagnosticField(list, '下游交付结果', deliveryOutcome(request.deliveryOutcome || request.transportOutcome));
  appendDiagnosticField(list, '底层传输状态', diagnosticValue(request.transportOutcome));
  appendDiagnosticField(list, '事件观测是否截断', request.observationTruncated == null ? '未记录' : request.observationTruncated ? '是；末次事件信息可能不完整' : '否');
  const first = request.firstDisconnect;
  if (first) {
    appendDiagnosticField(list, '最先观察到的端 / 事件', `${disconnectSideLabels[first.side] || disconnectSideLabels.unknown} / ${diagnosticValue(first.event)}`);
    appendDiagnosticField(list, '断开时间 / 耗时 / 尝试', `${diagnosticDate(first.at)} / ${duration(first.elapsedMs)} / ${diagnosticValue(first.attempt)}`);
  }
  body.append(list);
  const requestError = request.error || first?.error;
  if (isExpectedClientClosePropagation(first, requestError)) {
    body.append(diagnosticElement('p', '客户端先关闭连接；随后出现的 Premature close 是管道结束的伴随状态，不作为独立故障。', 'small muted'));
  } else {
    const error = diagnosticErrorText(requestError);
    if (error) body.append(diagnosticElement('pre', error, 'diagnostic-error'));
  }
  const attempts = Array.isArray(request.attemptHistory) ? request.attemptHistory.slice(-5) : [];
  if (attempts.length) {
    const history = diagnosticElement('ol', null, 'diagnostic-attempts');
    attempts.forEach(attempt => {
      const item = diagnosticElement('li');
      const observation = attempt.firstDisconnect;
      const parts = [`尝试 ${diagnosticValue(attempt.attempt)}`];
      if (attempt.status != null) parts.push(`HTTP ${attempt.status}`);
      if (attempt.outcome) parts.push(outcome(attempt.outcome));
      if (attempt.transportOutcome) parts.push(String(attempt.transportOutcome));
      if (observation) parts.push(`先观察到 ${disconnectSideLabels[observation.side] || disconnectSideLabels.unknown} · ${diagnosticValue(observation.event)}`);
      if (attempt.at || attempt.endedAt) parts.push(diagnosticDate(attempt.at || attempt.endedAt));
      if (attempt.elapsedMs != null) parts.push(duration(attempt.elapsedMs));
      item.append(diagnosticElement('span', parts.join(' · ')));
      const rawAttemptError = attempt.error || observation?.error;
      const attemptError = isExpectedClientClosePropagation(observation, rawAttemptError) ? '' : diagnosticErrorText(rawAttemptError);
      if (attemptError) item.append(diagnosticElement('pre', attemptError, 'diagnostic-error'));
      history.append(item);
    });
    body.append(diagnosticElement('p', '最近尝试记录（最多 5 条）', 'small muted'), history);
  }
  body.append(diagnosticElement('p', '这里仅说明代理先观察到哪一端断开，不等同于服务商责任。上游终止事件或完成结果不代表客户端已确认收到全部内容。', 'small muted diagnostic-caveat'));
  details.append(body);
  return details;
}
function renderDiagnosticRuntime(runtime = {}) {
  const parts = [];
  if (runtime.processPid != null) parts.push(`当前 PID ${runtime.processPid}`);
  if (runtime.processStartedAt) parts.push(`启动 ${diagnosticDate(runtime.processStartedAt)}`);
  if (runtime.diagnosticsVersion != null) parts.push(`诊断 v${runtime.diagnosticsVersion}`);
  const log = runtime.diagnosticLog;
  if (log && typeof log === 'object') {
    parts.push(log.enabled === false ? '持久诊断日志未启用' : runtime.diagnosticsVersion >= 2 ? '持久诊断日志已启用' : '持久日志状态');
    if (log.dropped != null) parts.push(`丢弃 ${log.dropped} 条`);
    if (log.writeErrors != null) parts.push(`写入失败 ${log.writeErrors} 次`);
    if (log.queued != null) parts.push(`待写 ${log.queued} 条`);
    if (log.written != null) parts.push(`已写 ${log.written} 条`);
    if (log.lastErrorCode) parts.push(`最近写入错误：${log.lastErrorCode} · ${diagnosticDate(log.lastErrorAt)}`);
  }
  $('diagnosticRuntimeStatus').textContent = parts.length ? parts.join(' · ') : '当前服务未提供新版持久诊断状态。';
  $('diagnosticRuntimeStatus').classList.toggle('warn', Number(log?.dropped) > 0 || Number(log?.writeErrors) > 0);
}
function renderRequestHistory(requests) {
  const root = $('detailRequestRows');
  const openIds = new Set([...root.querySelectorAll('details[open]')].map(element => element.dataset.requestDiagnostic));
  const focusedDiagnosticId = document.activeElement?.closest?.('details[data-request-diagnostic]')?.dataset.requestDiagnostic || '';
  const rows = requests.flatMap(request => {
    const row = document.createElement('tr');
    row.className = 'request-data-row';
    const cell = (label, value, secondary, className = '') => {
      const td = diagnosticElement('td', value);
      td.dataset.label = label;
      if (className) td.className = className;
      if (secondary) td.append(diagnosticElement('small', secondary));
      row.append(td);
      return td;
    };
    const effort = reasoningInfo(request);
    const attempts = diagnosticCount(request.attempts);
    cell('时间 / 接口', time(request.startedAt) || '未记录', `${request.method || '—'} ${request.path || '—'}`);
    cell('请求模型', modelValue(request.requestedModel));
    cell('请求智能程度', reasoningValue(effort.value), effort.source);
    cell('上游实际模型', upstreamModelValue(request));
    cell('上游智能程度', upstreamReasoningValue(request), upstreamReasoningLocation(request), 'mobile-secondary');
    cell('模型来源位置', upstreamModelLocation(request), '', 'mobile-secondary');
    cell('模式', request.streamMode === 'passthrough' ? '即时流式' : '整段缓冲');
    const timingLabels = { prepareMs: '本地准备', upstreamHeadersMs: '上游响应头', firstByteMs: '首包', firstTokenMs: '首字', totalMs: '总耗时' };
    ['prepareMs', 'upstreamHeadersMs', 'firstByteMs', 'firstTokenMs', 'totalMs'].forEach(key => cell(timingLabels[key], duration(request[key]), '', ['prepareMs', 'upstreamHeadersMs'].includes(key) ? 'mobile-secondary' : ''));
    cell('尝试 / 重试', attempts == null ? '未记录' : `${attempts} / ${Math.max(0, attempts - 1)}`);
    cell('状态', outcome(request.upstreamOutcome || request.outcome), `${request.status ? `HTTP ${request.status} · ` : ''}${deliveryOutcome(request.deliveryOutcome || request.transportOutcome)}`);
    // Diagnostics need the table's full width. Keeping the expandable panel in
    // the narrow status cell clips it at the right edge and makes long metadata
    // unreadable, especially when the table itself scrolls horizontally.
    const diagnosticRow = document.createElement('tr');
    diagnosticRow.className = 'request-diagnostic-row';
    const diagnosticCell = document.createElement('td');
    diagnosticCell.colSpan = 14;
    diagnosticCell.append(renderDiagnosticDetails(request, {
      open: openIds.has(String(request.requestId || request.startedAt || 'legacy')),
    }));
    diagnosticRow.append(diagnosticCell);
    return [row, diagnosticRow];
  });
  if (!rows.length) {
    const row = document.createElement('tr');
    const cell = diagnosticElement('td', '这条线路还没有请求记录', 'table-empty');
    cell.colSpan = 14;
    row.append(cell);
    rows.push(row);
  }
  root.replaceChildren(...rows);
  if (focusedDiagnosticId) root.querySelector(`details[data-request-diagnostic="${CSS.escape(focusedDiagnosticId)}"] summary`)?.focus();
}
function modelPair(request) {
  const requested = String(request?.requestedModel || '').trim();
  const upstream = String(request?.upstreamModel || '').trim();
  if (requested && upstream && requested !== upstream) return `${requested} → ${upstream}`;
  return upstream || requested || '—';
}
const modelValue = value => String(value || '').trim() || '未返回';
const sourceLabel = source => ({ event: '响应事件', body: '响应正文', header: '响应头' }[source] || '来源未知');
const upstreamStateLabels = { pending: '等待上游响应', not_provided: '上游未提供', not_observed: '未观察到', returned: '已返回' };
function upstreamModelState(request) {
  if (request?.upstreamModel) return 'returned';
  if (request?.upstreamModelState) return request.upstreamModelState;
  if (request?.outcome === 'in_progress') return 'pending';
  if (request?.outcome === 'completed' && (request?.status == null || Number(request.status) < 400)) return 'not_provided';
  return 'not_observed';
}
function upstreamModelValue(request) {
  const model = String(request?.upstreamModel || '').trim();
  return model || upstreamStateLabels[upstreamModelState(request)] || '未确定';
}
function upstreamModelLocation(request) {
  const location = String(request?.upstreamModelLocation || '').trim();
  if (location) return location;
  if (request?.upstreamModel) return `位置：${sourceLabel(request.upstreamModelSource)}`;
  return ({
    pending: '尚未收到可识别模型',
    not_provided: '响应中没有 model 字段',
    not_observed: '请求在识别模型前结束',
  }[upstreamModelState(request)] || '位置未知');
}
const upstreamReasoningStateLabels = { pending: '等待上游响应', not_provided: '上游未提供', not_observed: '未观察到', returned: '已返回' };
function upstreamReasoningState(request) {
  if (String(request?.upstreamReasoningEffort || '').trim()) return 'returned';
  if (request?.upstreamReasoningState) return request.upstreamReasoningState;
  if (request?.outcome === 'in_progress') return 'pending';
  if (request?.outcome === 'completed' && (request?.status == null || Number(request.status) < 400)) return 'not_provided';
  return 'not_observed';
}
function upstreamReasoningValue(request) {
  const effort = String(request?.upstreamReasoningEffort || '').trim();
  return effort ? reasoningValue(effort) : (upstreamReasoningStateLabels[upstreamReasoningState(request)] || '未确定');
}
function upstreamReasoningLocation(request) {
  const location = String(request?.upstreamReasoningLocation || '').trim();
  if (location) return location;
  return ({
    pending: '尚未收到可识别智能程度',
    not_provided: '响应中没有 reasoning.effort',
    not_observed: '请求在识别智能程度前结束',
  }[upstreamReasoningState(request)] || '位置未知');
}
const reasoningLabels = { none: '关闭', minimal: '最低', low: '轻度', medium: '中', high: '高', xhigh: '极高', max: '最大', ultra: '极高' };
function reasoningValue(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '未记录';
  const label = reasoningLabels[raw] || raw;
  return label === raw ? raw : `${label}（${raw}）`;
}
function reasoningInfo(request) {
  if (!request) return { value: '', source: '暂无请求' };
  const requested = String(request.reasoningEffort || '').trim();
  if (requested) return { value: requested, source: '请求参数' };
  const configured = String(state.diagnostics?.routing?.reasoningEffort || '').trim();
  return configured ? { value: configured, source: '当前配置默认' } : { value: '', source: '请求未携带该参数' };
}
const adminTokenKey = 'hotSwitchAdminToken';
try {
  const token = new URLSearchParams(location.search).get('admin_token');
  if (token) { localStorage.setItem(adminTokenKey, token); history.replaceState(null, '', location.pathname + location.hash); }
} catch {}
async function call(url, options = {}) {
  const { timeoutMs = 25000, ...requestOptions } = options;
  const headers = new Headers(options.headers);
  try { const token = localStorage.getItem(adminTokenKey); if (token) headers.set('x-hot-switch-admin-token', token); } catch {}
  const response = await fetch(url, { ...requestOptions, headers, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  const raw = text.slice(0, 16384);
  let result = null;
  try { result = text ? JSON.parse(text) : {}; } catch {}
  if (!response.ok) {
    const structured = result && typeof result === 'object'
      ? (typeof result.error === 'string' ? result.error : result.error?.message)
      : '';
    const plain = raw && !result ? raw.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
    const error = Error(structured || plain || `请求失败 (${response.status})`);
    error.status = response.status;
    if (result && typeof result === 'object') { error.code = result.code; error.payload = result; }
    throw error;
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('服务返回了无效的 JSON 数据');
  return result;
}
const stableSignature = value => JSON.stringify(value ?? null);
function configPayload(data) {
  if (!data || !Array.isArray(data.configs)) throw Error('线路配置响应缺少 configs 数组');
  return { configs: data.configs.filter(item => item && typeof item === 'object' && typeof item.id === 'string'), activeId: typeof data.activeId === 'string' ? data.activeId : null };
}
function diagnosticsPayload(data) {
  if (!data || typeof data.runtime !== 'object' || typeof data.routing !== 'object') throw Error('诊断响应缺少 runtime 或 routing');
  return { ...data, requests: Array.isArray(data.requests) ? data.requests.filter(item => item && typeof item === 'object') : [] };
}
function toast(message) {
  clearTimeout(toastTimer); $('toast').textContent = message; $('toast').classList.add('show');
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 4200);
}
function officialUrl(c) {
  try { const url = new URL(c.officialUrl || c.baseUrl); return ['https:', 'http:'].includes(url.protocol) ? url.href : ''; } catch { return ''; }
}
function balanceValue(b) {
  if (!b || b.status !== 'ok') return '<span class="balance-unavailable">' + (b ? '暂不可用' : '等待查询') + '</span>';
  const tokens = b.unit?.toUpperCase() === 'TOKENS';
  const symbol = { USD: '$', CNY: '¥', RMB: '¥' }[b.currency] || '';
  const number = Number(b.balance).toLocaleString('en-US', { minimumFractionDigits: tokens ? 0 : 4, maximumFractionDigits: tokens ? 0 : 4 });
  const unit = tokens ? 'TOKENS' : b.currency || b.unit || '余额单位未提供';
  return `${symbol}${number}<span class="unit">${esc(unit)}</span>`;
}
function balanceMarkup(c) {
  const b = state.balances.get(c.id), busy = state.pending.has(c.id), failed = b && b.status !== 'ok';
  const meta = busy ? '正在更新，保留上次结果…' : failed ? b.error || '余额接口不可用' : b ? `余额 · ${time(b.checkedAt || b.fetchedAt)}${b.keyRole === 'fallback' ? ' · 备用 Key' : ''}` : '可用余额';
  return `<div class="balance-top"><div class="balance-number ${b?.status === 'ok' && b.balance <= 0 ? 'empty-balance' : ''}">${balanceValue(b)}</div><button class="refresh-one" data-action="balance" data-id="${esc(c.id)}" aria-label="刷新 ${esc(c.name)} 的余额" title="刷新余额" ${busy ? 'disabled' : ''}>↻</button></div><p class="balance-meta ${failed && !busy ? 'error' : ''}" title="${esc(meta)}">${esc(meta)}</p>`;
}
function renderOverview() {
  $('configCount').textContent = state.configs.length;
  const results = state.configs.map(c => state.balances.get(c.id));
  const success = results.filter(b => b?.status === 'ok').length;
  const errors = results.filter(b => b && b.status !== 'ok').length;
  const pending = results.length - success - errors;
  $('balanceSummary').textContent = `余额可查 ${success} · 异常 ${errors}${pending ? ` · 待查询 ${pending}` : ''}`;
}
function render() {
  renderOverview();
  const localConnected = state.diagnostics?.routing?.usesLocalProxy === true;
  const query = $('search').value.trim().toLowerCase();
  const sortMode = state.sort || 'default';
  const items = state.configs.filter(c => {
    const b = state.balances.get(c.id);
    return (!query || `${c.name}\n${c.baseUrl}`.toLowerCase().includes(query)) &&
      (state.filter === 'all' || (state.filter === 'empty' ? b?.status === 'ok' && b.balance <= 0 : b && b.status !== 'ok'));
  }).sort((a, b) => {
    const activeDiff = Number(b.id === state.activeId) - Number(a.id === state.activeId);
    if (activeDiff !== 0) return activeDiff;
    if (sortMode === 'latency') {
      const pa = state.pings?.get(a.id), pb = state.pings?.get(b.id);
      const okA = pa && ['ok', 'reachable', 'fallback_ok'].includes(pa.status) && Number.isFinite(pa.latencyMs) ? pa.latencyMs : Number.POSITIVE_INFINITY;
      const okB = pb && ['ok', 'reachable', 'fallback_ok'].includes(pb.status) && Number.isFinite(pb.latencyMs) ? pb.latencyMs : Number.POSITIVE_INFINITY;
      if (okA !== okB) return okA - okB;
    } else if (sortMode === 'balance') {
      const ba = state.balances.get(a.id), bb = state.balances.get(b.id);
      const va = ba?.status === 'ok' && Number.isFinite(ba.balance) ? ba.balance : Number.NEGATIVE_INFINITY;
      const vb = bb?.status === 'ok' && Number.isFinite(bb.balance) ? bb.balance : Number.NEGATIVE_INFINITY;
      if (va !== vb) return vb - va;
    } else if (sortMode === 'name') {
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    }
    return 0;
  });
  if (!items.length) {
    $('list').innerHTML = `<div class="empty"><strong>${state.configs.length ? '没有符合条件的线路' : '添加你的第一条线路'}</strong>${state.configs.length ? '换个关键词，或选择“全部”查看。' : '可点击右上角「⚡ 一键配置 Codex」自动导入当前中转站并重启 ChatGPT 窗体，或手动填写 API 地址和 Key。'}</div>`;
    return;
  }
  $('list').innerHTML = items.map(c => {
    const selected = c.id === state.activeId, link = officialUrl(c);
    const switchLabel = switchBusy && switchTargetId === c.id
      ? (switchConnectLocal ? '正在接入并切换…' : '正在切换…')
      : selected ? (localConnected ? '✓ 已接入' : '接入本项目') : (localConnected ? '切换线路 →' : '接入并切换 →');
    const switchDisabled = switchBusy || (selected && localConnected);
    const pingPill = typeof renderPingPill === 'function' ? renderPingPill(state.pings?.get(c.id), state.pinging?.has(c.id), 'codex', c.id, c.name) : '';
    const keyRowHtml = pingPill
      ? `<div class="key-row"><p class="mono key-preview">${esc(c.keyPreview)}${c.fallbackKeyPreview ? ' · 含备用 Key' : ''}</p>${pingPill}</div>`
      : `<p class="mono key-preview">${esc(c.keyPreview)}${c.fallbackKeyPreview ? ' · 含备用 Key' : ''}</p>`;
    return `<article class="route ${selected ? 'current' : ''}" data-route="${esc(c.id)}"><div class="route-head"><span class="route-avatar">${esc(Array.from(c.name)[0]?.toUpperCase() || 'R')}</span><div class="route-title"><h3 class="route-name" title="${esc(c.name)}">${esc(c.name)}</h3><span class="route-state">${selected ? (localConnected ? '本项目已接入' : '待接入本项目') : '可切换线路'}</span></div>${link ? `<a class="official-link" href="${esc(link)}" target="_blank" rel="noopener noreferrer" aria-label="打开 ${esc(c.name)} 官网">官网 ↗</a>` : ''}</div><p class="mono muted url route-url" title="${esc(c.baseUrl)}">${esc(c.baseUrl)}</p>${keyRowHtml}<div class="route-balance" id="balance-${esc(c.id)}">${balanceMarkup(c)}</div><div class="route-actions"><button class="button subtle" data-action="iqtest" data-id="${esc(c.id)}">智商测试</button><button class="button subtle" data-action="detail" data-id="${esc(c.id)}">详情</button><button class="button subtle" data-action="duplicate" data-id="${esc(c.id)}" title="复制此站点配置并填入新 Key">复制</button><button class="button subtle" data-action="edit" data-id="${esc(c.id)}">编辑</button><button class="button subtle danger" data-action="remove" data-id="${esc(c.id)}">删除</button><button class="button switch" data-action="activate" data-id="${esc(c.id)}" ${switchDisabled ? 'disabled' : ''}>${switchLabel}</button></div></article>`;
  }).join('');
}
function scheduleRender() {
  if (renderFrame) return;
  renderFrame = requestAnimationFrame(() => { renderFrame = 0; render(); });
}
function updateBalance(id) {
  const c = state.configs.find(c => c.id === id), node = $(`balance-${id}`);
  if (c && node) node.innerHTML = balanceMarkup(c);
  renderOverview();
  if (state.detailId === id) renderDetail();
  if (state.filter !== 'all') scheduleRender();
}
async function loadConfigs() {
  try {
    const data = configPayload(await call('/api/configs'));
    const nextSignature = stableSignature(data);
    state.configs = data.configs; state.activeId = data.activeId;
    $('loadError').hidden = true;
    if (nextSignature !== configSignature) {
      configSignature = nextSignature;
      render();
      if (state.detailId) renderDetail({ routeChanged: true });
    } else renderOverview();
  } catch (error) {
    $('loadError').textContent = `加载线路失败：${error.message}。点击“刷新状态”重试。`;
    $('loadError').hidden = false;
    if (!state.configs.length) $('list').innerHTML = '<div class="empty">线路暂未加载，请检查本地服务。</div>';
    throw error;
  }
}
function loadOneBalance(id, force = false) {
  if (state.pending.has(id)) return state.pending.get(id);
  const task = Promise.resolve().then(async () => {
    try {
      const result = await call(`/api/configs/${encodeURIComponent(id)}/balance`, { method: force ? 'POST' : 'GET' });
      if (typeof result.status !== 'string') throw Error('余额响应缺少 status');
      state.balances.set(id, result);
    }
    catch (error) { state.balances.set(id, { status: 'error', error: error.message }); }
    finally { state.pending.delete(id); updateBalance(id); }
    return state.balances.get(id);
  });
  state.pending.set(id, task); updateBalance(id); return task;
}
function loadBalances(force = false) {
  if (balanceBatch) return balanceBatch;
  const items = [...state.configs].sort((a, b) => Number(b.id === state.activeId) - Number(a.id === state.activeId));
  let cursor = 0;
  const worker = async () => { while (cursor < items.length) await loadOneBalance(items[cursor++].id, force); };
  $('refreshAll').disabled = true; $('refreshAll').textContent = '正在查询…';
  balanceBatch = Promise.all(Array.from({ length: Math.min(3, items.length) }, worker)).finally(() => {
    balanceBatch = null; $('refreshAll').disabled = false; $('refreshAll').textContent = '↻ 刷新余额';
    lastBalanceRefreshAt = Date.now();
    $('updatedAt').textContent = `余额更新于 ${time(Date.now())}`;
  });
  return balanceBatch;
}
function renderRouting(routing) {
  $('detailRouting').classList.toggle('warn', !routing.usesLocalProxy);
  $('switchHelp').hidden = routing.usesLocalProxy === true;
  $('routingTitle').textContent = routing.status !== 'ok' ? '暂时无法读取 Codex 配置' : routing.usesLocalProxy ? 'Codex 配置已指向本项目' : 'Codex 配置目前指向其他服务';
  $('routingDetail').textContent = routing.status !== 'ok' ? '可根据最近请求记录确认流量是否经过这里。' :
    `${routing.provider} · ${routing.baseUrl || '默认 API 地址'} · ${routing.usesLocalProxy ? '已打开会话是否生效，以请求记录为准。' : '本页选线只影响经过本项目的请求。'}`;
  $('refreshStatus').textContent = routing.usesLocalProxy ? '恢复 CC Switch' : '接入本项目';
  $('detailRoutingNote').textContent = routing.status !== 'ok' ? '暂时无法读取 Codex 配置。' : `${routing.provider} · ${routing.baseUrl || '默认 API 地址'} · ${routing.usesLocalProxy ? '本项目已接入' : '本项目选线只影响经过本项目的请求'}`;
  render();
}
function renderDiagnostics(data, { routingChanged = true, requestsChanged = true } = {}) {
  const { runtime, routing, requests } = data;
  renderDiagnosticRuntime(runtime);
  $('serviceStatus').textContent = `服务在线 · ${runtime.activeProxyRequests} 个请求处理中`;
  $('serviceStatus').className = 'service-status ok';
  if (routingChanged) renderRouting(routing);
  $('refreshStatus').disabled = switchBusy || Boolean(runtime.routingSwitching);
  if (state.detailId && (routingChanged || requestsChanged)) renderDetail({ routeChanged: routingChanged, requestsChanged });
}
function updateRouteModelControls() {
  $('routeModelsFetch').disabled = routeModelState.busy || !state.detailId;
  $('routeModelsFetch').textContent = routeModelState.busyKind === 'fetch' ? '正在获取模型…' : '获取当前线路模型';
  $('routeModelsImportEnabled').disabled = routeModelState.busy || !routeModelState.importAvailable || !routeModelState.models.some(model => !model.imported);
  $('routeModelsImportEnabled').checked = routeModelState.importEnabled;
  $('routeModelsImport').disabled = routeModelState.busy || !routeModelState.importAvailable || !routeModelState.importEnabled || routeModelState.selected.size === 0;
  $('routeModelsImport').textContent = routeModelState.busyKind === 'import' ? '正在导入…' : '确认导入选中模型';
  $('routeModelsImportHint').textContent = !routeModelState.importAvailable
    ? '模型目录当前不可写；仍可预览上游返回的模型。'
    : !routeModelState.importEnabled
    ? '仅预览；勾选导入开关才会写入 Codex 模型选择器。'
    : routeModelState.selected.size
      ? `已选择 ${routeModelState.selected.size} 个未导入模型；点击确认后才会写入。`
      : '请先勾选至少一个未导入模型。';
}
function renderRouteModels() {
  $('routeModelsError').textContent = routeModelState.error;
  $('routeModelsError').hidden = !routeModelState.error;
  $('routeModelsPreview').hidden = !routeModelState.loaded;
  const grid = $('routeModelsGrid');
  grid.replaceChildren();
  if (routeModelState.loaded) {
    const count = routeModelState.models.length;
    $('routeModelsMeta').textContent = `发现 ${count} 个模型${routeModelState.protocol ? ` · 协议 ${routeModelState.protocol}` : ''}${Number.isFinite(routeModelState.elapsedMs) ? ` · ${routeModelState.elapsedMs} ms` : ''}。${routeModelState.importAvailable ? '已导入模型无需重复选择。' : `导入不可用：${routeModelState.catalogError || 'Codex 模型目录不可用'}`}`;
    $('routeModelsMeta').classList.toggle('unavailable', !routeModelState.importAvailable);
    if (!count) grid.append(diagnosticElement('p', '该线路未返回任何模型。', 'small muted'));
    for (const model of routeModelState.models) {
      const label = diagnosticElement('label', null, `route-model-item${model.imported ? ' imported' : ''}`);
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox'; checkbox.dataset.modelId = model.id;
      checkbox.checked = routeModelState.selected.has(model.id); checkbox.disabled = model.imported || routeModelState.busy || !routeModelState.importAvailable;
      const content = diagnosticElement('span', null, 'route-model-text');
      content.append(diagnosticElement('strong', model.name || model.id));
      if (model.name && model.name !== model.id) content.append(diagnosticElement('small', model.id));
      if (model.ownedBy) content.append(diagnosticElement('small', model.ownedBy));
      label.append(checkbox, content);
      if (model.imported) label.append(diagnosticElement('span', '已导入', 'route-model-badge'));
      grid.append(label);
    }
  }
  updateRouteModelControls();
}
function resetRouteModels(routeId) {
  routeModelState.generation += 1;
  routeModelState.routeId = routeId;
  routeModelState.models = []; routeModelState.selected.clear();
  routeModelState.loaded = false; routeModelState.importEnabled = false;
  routeModelState.importAvailable = true; routeModelState.catalogError = '';
  routeModelState.busy = false; routeModelState.busyKind = '';
  routeModelState.error = ''; routeModelState.protocol = ''; routeModelState.elapsedMs = null;
  renderRouteModels();
}
async function fetchRouteModels() {
  const routeId = state.detailId;
  if (!routeId || routeModelState.busy) return;
  const generation = ++routeModelState.generation;
  routeModelState.models = []; routeModelState.selected.clear();
  routeModelState.loaded = false; routeModelState.importEnabled = false;
  routeModelState.importAvailable = true; routeModelState.catalogError = '';
  routeModelState.busy = true; routeModelState.busyKind = 'fetch'; routeModelState.error = '';
  renderRouteModels();
  try {
    const data = await call(`/api/configs/${encodeURIComponent(routeId)}/models`, { timeoutMs: 45000 });
    if (routeModelState.generation !== generation || state.detailId !== routeId) return;
    if (!Array.isArray(data.models)) throw Error('模型列表响应缺少 models 数组');
    const seen = new Set();
    routeModelState.models = data.models.filter(model => {
      if (!model || typeof model.id !== 'string' || !model.id.trim() || seen.has(model.id)) return false;
      seen.add(model.id); return true;
    });
    routeModelState.selected.clear(); routeModelState.loaded = true;
    routeModelState.importEnabled = false;
    routeModelState.importAvailable = data.importAvailable !== false;
    routeModelState.catalogError = typeof data.catalogError === 'string' ? data.catalogError : '';
    routeModelState.protocol = typeof data.protocol === 'string' ? data.protocol : '';
    routeModelState.elapsedMs = Number.isFinite(data.elapsedMs) ? data.elapsedMs : null;
  } catch (error) {
    if (routeModelState.generation !== generation || state.detailId !== routeId) return;
    routeModelState.error = `获取模型失败：${error.message}`;
  } finally {
    if (routeModelState.generation === generation && state.detailId === routeId) {
      routeModelState.busy = false; routeModelState.busyKind = '';
      renderRouteModels();
    }
  }
}
async function importRouteModels() {
  const routeId = state.detailId;
  if (!routeId || routeModelState.busy || !routeModelState.importEnabled || !routeModelState.selected.size) return;
  const generation = routeModelState.generation;
  const modelIds = [...routeModelState.selected];
  routeModelState.busy = true; routeModelState.busyKind = 'import'; routeModelState.error = '';
  renderRouteModels();
  let result;
  try {
    result = await call(`/api/configs/${encodeURIComponent(routeId)}/models/import`, {
      method: 'POST', timeoutMs: 45000, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelIds }),
    });
    if (state.detailId !== routeId || routeModelState.routeId !== routeId || routeModelState.generation !== generation) return;
    const added = Array.isArray(result.added) ? result.added.length : Number(result.added) || 0;
    const skipped = Array.isArray(result.skipped) ? result.skipped.length : Number(result.skipped) || 0;
    toast(`模型导入完成：新增 ${added} 个${skipped ? `，跳过 ${skipped} 个` : ''}。若 Codex 已打开，请重新打开模型选择器。`);
  } catch (error) {
    if (state.detailId === routeId && routeModelState.routeId === routeId && routeModelState.generation === generation) routeModelState.error = `导入失败：${error.message}`;
  } finally {
    if (state.detailId === routeId && routeModelState.routeId === routeId && routeModelState.generation === generation) {
      routeModelState.busy = false; routeModelState.busyKind = '';
      renderRouteModels();
    }
  }
  if (result && state.detailId === routeId && routeModelState.generation === generation) await fetchRouteModels();
}
function renderDetail({ requestsChanged = true } = {}) {
  const route = state.configs.find(c => c.id === state.detailId);
  if (!route) { closeDetail(); return; }
  if (routeModelState.routeId !== route.id) resetRouteModels(route.id);
  const requests = (state.diagnostics?.requests || []).filter(request => request.routeId === route.id);
  const last = requests[0];
  const link = officialUrl(route);
  const connected = state.diagnostics?.routing?.usesLocalProxy === true;
  const selected = route.id === state.activeId;
  $('homeHeading').hidden = true; $('homeView').hidden = true; $('detectView').hidden = true; $('claudeView').hidden = true; $('detailView').hidden = false;
  $('detailTitle').textContent = route.name;
  $('detailUrl').textContent = route.baseUrl;
  $('detailState').textContent = selected ? (connected ? '本项目已接入' : '待接入本项目') : '可切换线路';
  $('detailState').classList.toggle('current-detail-state', selected && connected);
  $('detailBalance').innerHTML = balanceValue(state.balances.get(route.id));
  $('detailKey').textContent = `${route.keyPreview || '未设置'}${route.fallbackKeyPreview ? ' · 含备用 Key' : ''}`;
  $('detailBalancePath').textContent = route.balancePath || '默认 /v1/usage';
  $('detailRequestCount').textContent = `${requests.length} 条`;
  $('detailOfficial').hidden = !link;
  if (link) $('detailOfficial').href = link;
  $('detailFirstToken').textContent = duration(last?.firstTokenMs);
  $('detailFirstByte').textContent = duration(last?.firstByteMs);
  $('detailTotal').textContent = duration(last?.totalMs);
  $('detailLatestTime').textContent = last ? `${time(last.startedAt)} · ${outcome(last.upstreamOutcome || last.outcome)} · ${deliveryOutcome(last.deliveryOutcome || last.transportOutcome)}` : '暂无记录';
  $('detailRequestedModel').textContent = modelValue(last?.requestedModel);
  $('detailUpstreamModel').textContent = upstreamModelValue(last);
  $('detailUpstreamSource').textContent = `模型位置：${upstreamModelLocation(last)}`;
  $('detailUpstreamReasoningEffort').textContent = upstreamReasoningValue(last);
  $('detailUpstreamReasoningSource').textContent = `位置：${upstreamReasoningLocation(last)}`;
  const latestReasoning = reasoningInfo(last);
  $('detailReasoningEffort').textContent = reasoningValue(latestReasoning.value);
  $('detailReasoningSource').textContent = `来源：${latestReasoning.source}`;
  $('detailLatestHint').textContent = last ? `接口 ${last.method} ${last.path} · ${last.streamMode === 'passthrough' ? '即时流式' : '整段缓冲'} · 本地准备 ${duration(last.prepareMs)} · 上游响应头 ${duration(last.upstreamHeadersMs)} · 尝试 ${last.attempts} 次（重试 ${Math.max(0, last.attempts - 1)} 次） · HTTP ${last.status ?? '—'}` : '该线路还没有经过本项目的请求。';
  $('detailHistoryCount').textContent = `${requests.length} 条`;
  if (requestsChanged) {
    const latestDiagnostic = $('detailLatestDiagnostic');
    const previousLatest = latestDiagnostic.querySelector('details');
    const keepLatestOpen = previousLatest?.open && previousLatest.dataset.requestDiagnostic === String(last?.requestId || last?.startedAt || 'legacy');
    latestDiagnostic.replaceChildren(...(last ? [renderDiagnosticDetails(last, { latest: true, open: keepLatestOpen })] : []));
    latestDiagnostic.hidden = !last;
    renderRequestHistory(requests);
  }
  $('detailActivate').textContent = switchBusy && switchTargetId === route.id
    ? (switchConnectLocal ? '正在接入并切换…' : '正在切换…')
    : selected ? (connected ? '✓ 已接入' : '接入本项目') : (connected ? '切换线路 →' : '接入并切换 →');
  $('detailActivate').disabled = switchBusy || (selected && connected);
  $('detailRouting').classList.toggle('warn', !connected);
}
function openDetail(id, { replace = false, focus = true } = {}) {
  state.detailId = id;
  const nextUrl = `${location.pathname}${location.search}#route=${encodeURIComponent(id)}`;
  history[replace ? 'replaceState' : 'pushState']({ routeId: id, fromHome: !replace }, '', nextUrl);
  renderDetail();
  window.scrollTo(0, 0);
  if (focus) requestAnimationFrame(() => $('detailBack').focus());
  if (diagnosticsTask) diagnosticsTask.finally(() => { if (state.detailId === id) loadDiagnostics(); });
  else loadDiagnostics();
}
function showHome({ focusReturn = true } = {}) {
  const returningId = detailReturnRouteId;
  state.detailId = null;
  if (routeModelState.routeId) resetRouteModels(null);
  $('homeHeading').hidden = false; $('detailView').hidden = true; $('detectView').hidden = true; $('claudeView').hidden = true; $('homeView').hidden = false; setNav('codex');
  if (focusReturn && returningId) requestAnimationFrame(() => document.querySelector(`[data-route="${CSS.escape(returningId)}"] [data-action="detail"]`)?.focus());
}
function closeDetail() {
  if (history.state?.fromHome) history.back();
  else {
    history.replaceState(null, '', location.pathname + location.search);
    showHome();
  }
}
function loadDiagnostics({ preferStatus = false } = {}) {
  if (diagnosticsTask) return diagnosticsTask;
  const generation = diagnosticsGeneration;
  const query = new URLSearchParams({ limit: state.detailId ? '50' : '1' });
  if (state.detailId) query.set('routeId', state.detailId);
  const task = Promise.resolve().then(async () => {
    if (generation !== diagnosticsGeneration) return null;
    if (preferStatus && statusEndpoint !== false) {
      try {
        const status = await call('/api/status', { timeoutMs: 8000 });
        if (generation !== diagnosticsGeneration) return null;
        statusEndpoint = true;
        if (status.runtime && status.routing) {
          const marker = stableSignature(status.requestsVersion ?? status.requestVersion ?? status.latestRequestId ?? status.diagnosticsUpdatedAt ?? null);
          const hasUsefulMarker = marker !== 'null';
          const nextRoutingSignature = stableSignature(status.routing);
          const routingChanged = nextRoutingSignature !== routingSignature;
          routingSignature = nextRoutingSignature;
          if (state.diagnostics) {
            const merged = { ...state.diagnostics, runtime: status.runtime, routing: status.routing };
            state.diagnostics = merged;
            renderDiagnostics(merged, { routingChanged, requestsChanged: false });
          }
          if (hasUsefulMarker && marker === statusRequestMarker && state.diagnostics) return null;
          statusRequestMarker = marker;
        }
      } catch (error) {
        if (generation !== diagnosticsGeneration) return null;
        if (error.status === 404) statusEndpoint = false;
      }
    }
    return call(`/api/diagnostics?${query}`);
  }).then(raw => {
    if (!raw || generation !== diagnosticsGeneration) return;
    const data = diagnosticsPayload(raw);
    const nextRoutingSignature = stableSignature(data.routing);
    const nextRequestSignature = stableSignature(data.requests);
    const routingChanged = nextRoutingSignature !== routingSignature;
    const requestsChanged = nextRequestSignature !== requestSignature;
    routingSignature = nextRoutingSignature; requestSignature = nextRequestSignature;
    state.diagnostics = data;
    renderDiagnostics(data, { routingChanged, requestsChanged });
  }).catch(error => {
    if (generation !== diagnosticsGeneration) return;
    $('serviceStatus').textContent = '服务状态获取失败'; $('serviceStatus').className = 'service-status error';
    $('detailRouting').classList.add('warn'); $('routingTitle').textContent = '无法更新状态，以下记录可能已过期';
    $('routingDetail').textContent = error.message;
  }).finally(() => { if (diagnosticsTask === task) diagnosticsTask = null; });
  diagnosticsTask = task;
  return task;
}
async function activate(id, connectLocal = state.diagnostics?.routing?.usesLocalProxy !== true) {
  if (switchBusy) return;
  switchBusy = true; switchTargetId = id; switchConnectLocal = connectLocal;
  $('refreshStatus').disabled = true;
  render(); if (state.detailId) renderDetail();
  try {
    const result = await call(`/api/configs/${encodeURIComponent(id)}/activate`, { method: 'POST', timeoutMs: connectLocal ? 65000 : 25000,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connectLocal }) });
    if (typeof result.activeId !== 'string') throw Error('切换响应缺少线路标识');
    state.activeId = result.activeId;
    // Polls started before the switch must not overwrite its authoritative result.
    diagnosticsGeneration += 1;
    diagnosticsTask = null;
    if (result.routing && typeof result.routing === 'object') {
      state.diagnostics = { runtime: {}, requests: [], ...state.diagnostics, routing: result.routing };
      routingSignature = stableSignature(result.routing);
      renderRouting(result.routing);
    }
    toast(connectLocal
      ? '已接入本项目并切换线路；新会话将使用这条线路。若已打开的设置页仍为英文，请重新打开 Codex。'
      : '线路已切换，新请求将使用这条线路');
  } finally {
    switchBusy = false; switchTargetId = null; switchConnectLocal = false;
    $('refreshStatus').disabled = false;
    render(); if (state.detailId) renderDetail();
  }
  // Diagnostic history is optional follow-up work, not part of switching a route.
  loadDiagnostics({ preferStatus: true });
}
function duplicateCodexRoute(sourceId) {
  const c = state.configs.find(item => item.id === sourceId);
  if (!c) return;
  openEditor('');
  $('modalTitle').textContent = '复制并新建线路';
  $('modalName').value = `${c.name} 副本`.slice(0, 120);
  $('modalBaseUrl').value = c.baseUrl || '';
  $('modalOfficialUrl').value = c.officialUrl || '';
  $('modalBalancePath').value = c.balancePath || '';
  $('modalAccountUserId').value = c.accountUserId || '';
  $('allowCrossOriginBalance').checked = c.allowCrossOriginBalance === true;
  updateCrossOriginWarning();
  $('modalApiKey').focus();
}
function renderPingPill(ping, busy, kind, id, name) {
  const attr = kind === 'claude' ? `data-claude-action="ping"` : `data-action="ping"`;
  if (busy) {
    return `<button type="button" class="ping-pill" ${attr} data-id="${esc(id)}" disabled>测速中…</button>`;
  }
  if (!ping) {
    return `<button type="button" class="ping-pill" ${attr} data-id="${esc(id)}" title="0 Token 测试 ${esc(name)} 响应延迟">⚡ 测速</button>`;
  }
  const ms = Number.isFinite(ping.latencyMs) ? `${ping.latencyMs}ms` : '';
  if (ping.status === 'ok' || ping.status === 'reachable') {
    const cls = ping.latencyMs <= 500 ? 'ok' : 'warn';
    const extra = ping.modelCount != null ? ` · 模型 ${ping.modelCount}` : '';
    return `<button type="button" class="ping-pill ${cls}" ${attr} data-id="${esc(id)}" title="连通正常${extra}（点击重测）">${esc(ms || '正常')}</button>`;
  }
  if (ping.status === 'fallback_ok') {
    return `<button type="button" class="ping-pill warn" ${attr} data-id="${esc(id)}" title="主 Key 不可用，备用 Key 可用（点击重测）">备用 ${esc(ms)}</button>`;
  }
  if (ping.status === 'rate_limited') {
    return `<button type="button" class="ping-pill warn" ${attr} data-id="${esc(id)}" title="${esc(ping.error || '429 限流')}">限流 ${esc(ms)}</button>`;
  }
  const label = ping.status === 'unauthorized' ? 'Key 异常' : ping.status === 'timeout' ? '超时' : '连接异常';
  return `<button type="button" class="ping-pill fail" ${attr} data-id="${esc(id)}" title="${esc(ping.error || label)}">${label}</button>`;
}

async function pingOneCodex(id) {
  if (state.pinging.has(id)) return;
  state.pinging.add(id);
  render();
  try {
    const result = await call(`/api/configs/${encodeURIComponent(id)}/ping`, { method: 'POST', timeoutMs: 15000 });
    state.pings.set(id, result);
    return result;
  } catch (error) {
    const failed = { id, status: 'error', error: error.message };
    state.pings.set(id, failed);
    return failed;
  } finally {
    state.pinging.delete(id);
    render();
  }
}

async function pingAllCodex() {
  const btn = $('pingAll');
  if (!state.configs.length) { toast('暂无线路可测速'); return; }
  btn.disabled = true;
  state.configs.forEach(c => state.pinging.add(c.id));
  render();
  try {
    const data = await call('/api/configs/ping', { method: 'POST', timeoutMs: 45000 });
    for (const item of data.pings || []) {
      if (item && typeof item.id === 'string') state.pings.set(item.id, item);
    }
    const okCount = (data.pings || []).filter(p => ['ok', 'reachable', 'fallback_ok'].includes(p.status)).length;
    toast(`测速完成：${okCount}/${state.configs.length} 条可用`);
  } catch (error) {
    toast(`批量测速失败：${error.message}`);
  } finally {
    state.pinging.clear();
    btn.disabled = false;
    render();
  }
}
function openEditor(id = '') {
  const c = state.configs.find(c => c.id === id);
  $('modalForm').reset(); $('formError').hidden = true;
  $('modalForm').dataset.kind = 'codex'; $('modalAuthRow').hidden = true; $('modalMappingRow').hidden = true; $('modalBaseUrl').placeholder = 'https://example.com/v1';
  $('modalId').value = id; $('modalTitle').textContent = id ? '编辑线路' : '新增线路';
  for (const [field, prop] of [['modalName','name'], ['modalBaseUrl','baseUrl'], ['modalOfficialUrl','officialUrl'], ['modalBalancePath','balancePath']]) $(field).value = c?.[prop] || '';
  $('modalAccountToken').value = ''; $('modalAccountUserId').value = c?.accountUserId || '';
  $('modalAccountToken').placeholder = c?.hasAccountToken ? '已设置，留空保留' : 'New API 系统访问令牌 nap_…';
  $('modalApiKey').required = !id; $('modalFallbackApiKey').disabled = false;
  $('allowCrossOriginBalance').checked = c?.allowCrossOriginBalance === true;
  $('clearFallbackRow').hidden = !c?.fallbackKeyPreview;
  updateCrossOriginWarning();
  $('modal').showModal(); $('modalName').focus();
}
function updateCrossOriginWarning() {
  const balancePath = $('modalBalancePath').value.trim();
  let crossOrigin = false;
  try {
    const base = new URL($('modalBaseUrl').value.trim());
    const balance = new URL(balancePath || '/v1/usage', base);
    crossOrigin = /^https?:$/.test(balance.protocol) && balance.origin !== base.origin;
  } catch {}
  const allowed = $('allowCrossOriginBalance').checked;
  $('crossOriginBalanceWarning').hidden = !crossOrigin && !allowed;
  $('crossOriginBalanceWarning').textContent = crossOrigin
    ? (allowed ? '已允许跨域发送：查询余额时 API Key 将发往另一个主机，请确认该域名可信。' : '当前余额地址与 API 地址不同源。若不显式允许，服务应拒绝向该主机发送 API Key。')
    : '开启后，完整 URL 形式的余额接口可以将 API Key 发往不同主机。';
}
async function removeConfig(id) {
  const c = state.configs.find(c => c.id === id);
  if (!confirm(`确定删除“${c?.name || '该线路'}”？${id === state.activeId ? '删除后将自动选中列表中的第一条线路。' : ''}`)) return;
  await call(`/api/configs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  state.balances.delete(id); state.pings.delete(id); if (state.detailId === id) closeDetail(); await loadConfigs(); toast('线路已删除');
}
$('modalForm').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = event.submitter || $('modalForm').querySelector('[type=submit]'), id = $('modalId').value;
  if ($('modalForm').dataset.kind === 'claude') { await submitClaudeEditor(submit); return; }
  const body = { name: $('modalName').value.trim(), baseUrl: $('modalBaseUrl').value.trim(), officialUrl: $('modalOfficialUrl').value.trim(), balancePath: $('modalBalancePath').value.trim(), allowCrossOriginBalance: $('allowCrossOriginBalance').checked, accountUserId: $('modalAccountUserId').value.trim() };
  const accountToken = $('modalAccountToken').value.trim();
  if (accountToken) body.accountToken = accountToken;
  if (!body.name) { $('modalName').focus(); return; }
  const primary = $('modalApiKey').value.trim(), fallback = $('modalFallbackApiKey').value.trim();
  if (!id || primary) body.primaryApiKey = primary;
  if ($('clearFallback').checked) body.fallbackApiKey = '';
  else if (!id || fallback) body.fallbackApiKey = fallback;
  submit.disabled = true; $('formError').hidden = true;
  try {
    const isOnboard = !id && $('modalForm').dataset.onboard === 'true';
    if (isOnboard) {
      const onboardResult = await call('/api/codex/onboard', {
        method: 'POST',
        timeoutMs: 75000,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: body.name, baseUrl: body.baseUrl, apiKey: primary, connectLocal: true, restartApp: true }),
      });
      delete $('modalForm').dataset.onboard;
      await loadConfigs();
      await loadDiagnostics({ preferStatus: true });
      $('modal').close();
      if (onboardResult.activeId) loadOneBalance(onboardResult.activeId, true);
      toast(onboardResult.appRestart?.ok ? '已导入中转站、切到本地代理并重启 ChatGPT 窗体' : '已导入中转站并切到本地代理');
      return;
    }
    const result = await call(id ? `/api/configs/${encodeURIComponent(id)}` : '/api/configs', { method: id ? 'PUT' : 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!result.config || typeof result.config.id !== 'string') throw Error('保存响应缺少线路标识');
    await loadConfigs(); $('modal').close(); toast(id ? '线路已更新' : '线路已添加');
    if (id && id === state.detailId) resetRouteModels(id);
    loadOneBalance(result.config.id, true);
  } catch (error) { $('formError').textContent = error.message; $('formError').hidden = false; }
  finally { submit.disabled = false; }
});
$('modal').addEventListener('close', () => { $('modalApiKey').value = ''; $('modalFallbackApiKey').value = ''; delete $('modalForm').dataset.onboard; });
$('clearFallback').addEventListener('change', () => { $('modalFallbackApiKey').disabled = $('clearFallback').checked; });
for (const id of ['modalBaseUrl', 'modalBalancePath']) $(id).addEventListener('input', updateCrossOriginWarning);
$('allowCrossOriginBalance').addEventListener('change', updateCrossOriginWarning);
for (const id of ['closeModal', 'cancelModal']) $(id).addEventListener('click', () => $('modal').close());
$('addRoute').addEventListener('click', () => openEditor());
async function onboardCodex({ restartApp = true } = {}) {
  const btn = $('onboardCodex');
  if (btn.disabled || switchBusy) return;
  btn.disabled = true;
  const prevText = btn.textContent;
  btn.textContent = '正在配置并重启…';
  try {
    const res = await call('/api/codex/onboard', {
      method: 'POST',
      timeoutMs: 75000,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectLocal: true, restartApp }),
    });
    await loadConfigs();
    if (res.routing && typeof res.routing === 'object') {
      state.diagnostics = { runtime: {}, requests: [], ...state.diagnostics, routing: res.routing };
      routingSignature = stableSignature(res.routing);
      renderRouting(res.routing);
    }
    loadDiagnostics({ preferStatus: true });
    if (res.activeId) loadOneBalance(res.activeId, true);
    const routeName = res.route?.name ? `「${res.route.name}」` : '当前线路';
    const restartMsg = res.appRestart?.launched || res.appRestart?.restarted
      ? '，ChatGPT 窗体已自动重启'
      : res.appRestart?.message ? `（${res.appRestart.message}）` : '';
    const actionLabel = res.importedCount > 1
      ? `已批量导入 ${res.importedCount} 条中转站并选中 ${routeName}`
      : res.action === 'imported'
        ? `已导入并选中 ${routeName}`
        : res.action === 'updated'
          ? `已同步更新并选中 ${routeName}`
          : `已选中 ${routeName}`;
    toast(`${actionLabel}，Codex 已切至本地代理${restartMsg}`);
  } catch (error) {
    if (error.code === 'API_KEY_REQUIRED' && error.payload?.detected) {
      openEditor();
      $('modalForm').dataset.onboard = 'true';
      $('modalTitle').textContent = '一键配置 Codex · 补充 Key';
      $('modalName').value = error.payload.detected.name || '';
      $('modalBaseUrl').value = error.payload.detected.baseUrl || '';
      $('formError').textContent = '已自动填入当前 Codex 中转站 URL，请粘贴 API Key 后保存，将自动接入并重启 ChatGPT 窗体。';
      $('formError').hidden = false;
      $('modalApiKey').focus();
      return;
    }
    if (error.code === 'NO_CODEX_RELAY_FOUND') {
      openEditor();
      $('modalForm').dataset.onboard = 'true';
      $('modalTitle').textContent = '添加第一条中转站并自动接入';
      $('formError').textContent = '未在 ~/.codex 中检测到外部中转站，填写后将自动接入本地代理并重启 ChatGPT 窗体。';
      $('formError').hidden = false;
      return;
    }
    toast(`一键配置失败：${error.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
  }
}
async function restartCodexWindow() {
  const btn = $('restartCodexApp');
  if (btn.disabled) return;
  btn.disabled = true;
  const prevText = btn.textContent;
  btn.textContent = '正在重启窗体…';
  try {
    const res = await call('/api/codex/restart-app', {
      method: 'POST',
      timeoutMs: 35000,
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    toast(res.appRestart?.message || 'ChatGPT 窗体已重启');
  } catch (error) {
    toast(`重启失败：${error.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
  }
}
$('onboardCodex').addEventListener('click', () => onboardCodex({ restartApp: true }));
$('restartCodexApp').addEventListener('click', restartCodexWindow);
$('pingAll').addEventListener('click', pingAllCodex);
$('routeSort').addEventListener('change', event => { state.sort = event.target.value || 'default'; render(); });
$('search').addEventListener('input', scheduleRender);
$('search').addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('search').value) {
    event.preventDefault();
    $('search').value = '';
    render();
  }
});
document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => {
  state.filter = button.dataset.filter;
  document.querySelectorAll('[data-filter]').forEach(b => { b.classList.toggle('selected', b === button); b.setAttribute('aria-pressed', String(b === button)); });
  render();
}));
$('list').addEventListener('click', async event => {
  const button = event.target.closest('button[data-action]');
  if (!button || button.disabled) return;
  const { action, id } = button.dataset;
  if (action === 'iqtest') { openIqTest('codex', id); return; }
  if (action === 'detail') { detailReturnRouteId = id; openDetail(id); return; }
  if (action === 'duplicate') { duplicateCodexRoute(id); return; }
  if (action === 'ping') { await pingOneCodex(id); return; }
  if (action === 'edit') { openEditor(id); return; }
  button.disabled = true;
  try {
    if (action === 'activate') await activate(id);
    if (action === 'remove') await removeConfig(id);
    if (action === 'balance') { const result = await loadOneBalance(id, true); toast(result.status === 'ok' ? '余额已更新' : `余额查询失败：${result.error || '接口不可用'}`); }
  } catch (error) { toast(error.message); }
  finally { if (button.isConnected) button.disabled = false; }
});
$('detailBack').addEventListener('click', closeDetail);
$('detailEdit').addEventListener('click', () => { if (state.detailId) openEditor(state.detailId); });
$('routeModelsFetch').addEventListener('click', fetchRouteModels);
$('routeModelsGrid').addEventListener('change', event => {
  const checkbox = event.target;
  if (!(checkbox instanceof HTMLInputElement) || checkbox.type !== 'checkbox' || checkbox.disabled) return;
  if (checkbox.checked) routeModelState.selected.add(checkbox.dataset.modelId);
  else routeModelState.selected.delete(checkbox.dataset.modelId);
  updateRouteModelControls();
});
$('routeModelsImportEnabled').addEventListener('change', event => {
  routeModelState.importEnabled = event.target.checked;
  updateRouteModelControls();
});
$('routeModelsImport').addEventListener('click', importRouteModels);
$('detailActivate').addEventListener('click', async () => {
  if (!state.detailId || $('detailActivate').disabled) return;
  try { await activate(state.detailId); } catch (error) { toast(error.message); }
});
$('refreshStatus').addEventListener('click', async () => {
  $('refreshStatus').disabled = true;
  try {
    await loadDiagnostics();
    if (state.diagnostics?.routing?.usesLocalProxy === true) {
      await call('/api/routing/restore', { method: 'POST', timeoutMs: 30000 });
      await loadDiagnostics();
      toast('已恢复 CC Switch；重新打开会话后生效');
    } else if (state.activeId) {
      await activate(state.activeId, true);
    } else {
      await loadConfigs();
      if (!state.balances.size) loadBalances();
    }
  }
  catch (error) { toast(error.message); }
  finally { $('refreshStatus').disabled = false; }
});
$('refreshAll').addEventListener('click', async () => {
  await loadBalances(true);
  const errors = state.configs.filter(c => state.balances.get(c.id)?.status !== 'ok').length;
  toast(errors ? `查询结束，${errors} 条线路未能获取余额，可筛选“查询异常”查看` : '全部余额已更新');
});
loadConfigs().then(() => {
  const hash = location.hash.replace(/^#/, '');
  const routeId = new URLSearchParams(hash).get('route');
  if (hash === 'detect') showDetect();
  else if (hash === 'claude') showClaude();
  else if (new URLSearchParams(hash).get('claude-route')) showClaude(new URLSearchParams(hash).get('claude-route'));
  else if (routeId && state.configs.some(config => config.id === routeId)) openDetail(routeId, { replace: true });
  else if (hash === 'onboard') {
    history.replaceState(null, '', location.pathname + location.search);
    onboardCodex({ restartApp: true });
  }
  return loadBalances();
}).catch(error => toast(error.message));
loadDiagnostics();
function balancesAreStale(maxAgeMs = 300000) {
  if (!state.configs.length) return false;
  return state.configs.some(config => {
    const balance = state.balances.get(config.id);
    if (!balance) return true;
    const timestamp = Date.parse(balance.checkedAt || balance.fetchedAt || '') || lastBalanceRefreshAt;
    return !timestamp || Date.now() - timestamp >= maxAgeMs;
  });
}
function resumeUpdates() {
  loadDiagnostics({ preferStatus: true });
  if (balancesAreStale()) loadBalances();
}
function handleHashNavigation() {
  const hash = location.hash.replace(/^#/, '');
  if (hash === 'detect') { showDetect(); return; }
  if (hash === 'claude') { showClaude(); return; }
  const claudeRouteId = new URLSearchParams(hash).get('claude-route');
  if (claudeRouteId) { showClaude(claudeRouteId); return; }
  const routeId = new URLSearchParams(hash).get('route');
  if (routeId && state.configs.some(config => config.id === routeId)) {
    state.detailId = routeId;
    renderDetail();
    requestAnimationFrame(() => $('detailBack').focus());
    loadDiagnostics();
  } else showHome();
}
window.addEventListener('popstate', handleHashNavigation);
window.addEventListener('hashchange', handleHashNavigation);
setInterval(() => { if (document.visibilityState === 'visible') loadDiagnostics({ preferStatus: true }); }, 10000);
setInterval(() => { if (document.visibilityState === 'visible' && balancesAreStale()) loadBalances(); }, 60000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') resumeUpdates(); });
window.addEventListener('online', resumeUpdates);

// APICheck-compatible black-box detection flow. The API key is kept only in
// this form and the request body; it is never placed in the URL or persisted.
const detectState = {
  mode: 'sequential', protocol: 'auto', resolvedProtocol: '', siteUrl: '', apiKey: '', models: [], model: '',
  probes: [], result: null, running: false, controller: null,
};
const detectProbeLabels = {
  SEC: '传输安全', D1: '协议连通性', HB: '接口心跳', D2: '响应结构', S3: '指令覆盖', D3: '身份一致性', D5: '内容 Canary',
  D7: '结构化输出', D8: '响应时延', D9: '性能稳定性', D11: '隐式身份与包装审计', D13: '多模态', D16: '能力指纹',
  D17: '响应签名', D18: '缓存创建与命中', D19: '文档识别', D20: '协议契约一致性', D21: '错误契约分类',
  D22: '身份证据评分', D23: 'Token 对账', D24: 'Nonce 重放检测', D25: '基线比对', D26: '推理档位校验', D27: '输出结构校验',
  S1: 'Token 注入', S5: '流完整性', S4: '错误信息泄露',
};
const detectFastIds = ['SEC', 'D1', 'HB', 'D2', 'S3', 'D3', 'D5', 'D8', 'D9', 'S4'];
const detectFullIds = ['SEC', 'D1', 'HB', 'D2', 'S3', 'D3', 'D5', 'D7', 'D8', 'D9', 'D11', 'D13', 'D16', 'D17', 'D18', 'D19', 'D20', 'D21', 'D22', 'D23', 'D24', 'D25', 'D26', 'D27', 'S1', 'S5', 'S4'];
const detectStatusLabels = { pass: '通过', partial: '存疑', fail: '不通过', skipped: '跳过', running: '检测中…', pending: '等待中' };
function detectIds() { return detectState.mode === 'fast' ? detectFastIds : detectFullIds; }
function detectUrlValue(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try { return new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).toString().replace(/\/$/, ''); } catch { return raw; }
}
function detectHeaders() {
  const headers = new Headers({ 'content-type': 'application/json' });
  try { const token = localStorage.getItem(adminTokenKey); if (token) headers.set('x-hot-switch-admin-token', token); } catch {}
  return headers;
}
function detectValid() {
  const site = detectUrlValue($('detectSiteUrl')?.value);
  let validUrl = false;
  try { const parsed = new URL(site); validUrl = ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password && !parsed.hash; } catch {}
  return validUrl && String($('detectApiKey')?.value || '').trim().length >= 8;
}
function showDetect() {
  state.detailId = null;
  if (routeModelState.routeId) resetRouteModels(null);
  $('homeHeading').hidden = true; $('homeView').hidden = true; $('detailView').hidden = true; $('claudeView').hidden = true; $('detectView').hidden = false; setNav('detect');
  window.scrollTo(0, 0); renderDetect();
}
function hideDetect() { $('detectView').hidden = true; $('homeView').hidden = false; }
function detectError(message) { $('detectError').textContent = message; $('detectError').hidden = !message; }
function resetDetectModels() {
  detectState.models = []; detectState.model = ''; detectState.resolvedProtocol = ''; detectState.result = null; detectState.probes = [];
  $('detectModelSection').hidden = true; $('detectResult').hidden = true; $('detectProbePanel').hidden = true;
}
function renderDetectModels() {
  const section = $('detectModelSection'), grid = $('detectModelGrid');
  section.hidden = !detectState.models.length;
  $('detectModelCount').textContent = `${detectState.models.length} 个`;
  grid.replaceChildren(...detectState.models.map(model => {
    const button = document.createElement('button'); button.type = 'button'; button.className = `detect-model${detectState.model === model.id ? ' active' : ''}`;
    button.title = model.id; button.dataset.model = model.id;
    button.append(diagnosticElement('strong', model.name || model.id));
    if (model.ownedBy) button.append(diagnosticElement('small', model.ownedBy));
    button.addEventListener('click', () => { if (!detectState.running) { detectState.model = model.id; renderDetect(); } });
    return button;
  }));
}
function renderDetectProbes() {
  const list = $('detectProbeList');
  list.replaceChildren(...detectState.probes.map(probe => {
    const item = document.createElement('div'); item.className = `detect-probe ${probe.status || 'pending'}`;
    const head = document.createElement('div'); head.className = 'detect-probe-head';
    head.append(diagnosticElement('span', probe.id, 'detect-probe-id'), diagnosticElement('strong', probe.label || detectProbeLabels[probe.id] || probe.id), diagnosticElement('span', detectStatusLabels[probe.status] || probe.status || '等待中', 'detect-probe-status'));
    const score = document.createElement('span'); score.className = 'detect-probe-score'; score.textContent = probe.status === 'pending' || probe.status === 'running' ? '—' : `${probe.score ?? 0}`;
    head.append(score); item.append(head);
    if (probe.summary) item.append(diagnosticElement('p', probe.summary, 'detect-probe-summary'));
    if (probe.elapsedMs != null && probe.elapsedMs > 0) item.append(diagnosticElement('small', duration(probe.elapsedMs), 'detect-probe-time'));
    return item;
  }));
  const finished = detectState.probes.filter(p => !['pending', 'running'].includes(p.status)).length;
  $('detectProbeSummary').textContent = `${finished}/${detectState.probes.length} 项已完成`;
}
function renderDetectResult(result) {
  const root = $('detectResult');
  if (!result) { root.hidden = true; root.replaceChildren(); return; }
  root.hidden = false; root.replaceChildren();
  const summary = document.createElement('div'); summary.className = 'detect-result-summary';
  const ring = document.createElement('div'); ring.className = `detect-score-ring result-${String(result.grade || 'F').toLowerCase()}`; ring.style.setProperty('--score-pct', `${Math.max(0, Math.min(100, Number(result.overallScore) || 0))}%`); ring.innerHTML = `<strong>${esc(result.overallScore ?? 0)}</strong><small>综合分</small>`;
  const title = document.createElement('div'); title.className = 'detect-result-title'; title.append(diagnosticElement('h2', '检测结果'), diagnosticElement('span', `${result.grade || 'F'} 级`, 'detect-grade'));
  title.append(diagnosticElement('p', `模型 ${result.model || detectState.model} · 延迟 ${result.latencyMs ?? '—'}ms · ${result.modelMatch ? '返回模型匹配' : '返回模型未确认'} · ${detectState.mode === 'fast' ? '快速检测' : '完整检测'}`, 'small muted'));
  summary.append(ring, title); root.append(summary);
  if (result.error) root.append(diagnosticElement('p', result.error, 'detect-result-warning'));
  const dims = document.createElement('div'); dims.className = 'detect-dimensions';
  (result.dimensions || []).forEach(dim => { const card = document.createElement('div'); card.className = 'detect-dimension'; card.innerHTML = `<div><strong>${esc(dim.label)}</strong><span>${esc(dim.score)}/${esc(dim.maxScore)}</span></div><div class="detect-dimension-track"><i style="width:${Math.max(0, Math.min(100, Number(dim.score) || 0))}%"></i></div>`; dims.append(card); });
  root.append(dims);
  const details = document.createElement('details'); details.className = 'detect-result-probes'; details.open = true; details.append(diagnosticElement('summary', '查看探针明细')); const list = document.createElement('div'); list.className = 'detect-probe-list';
  (result.probes || []).forEach(probe => { const copy = { ...probe }; const item = document.createElement('div'); item.className = `detect-probe ${copy.status || ''}`; item.innerHTML = `<div class="detect-probe-head"><span class="detect-probe-id">${esc(copy.id)}</span><strong>${esc(copy.label || detectProbeLabels[copy.id] || copy.id)}</strong><span class="detect-probe-status">${esc(detectStatusLabels[copy.status] || copy.status || '')}</span><span class="detect-probe-score">${copy.status === 'skipped' ? '—' : esc(copy.score ?? 0)}</span></div><p class="detect-probe-summary">${esc(copy.summary || '')}</p>${copy.elapsedMs ? `<small class="detect-probe-time">${esc(duration(copy.elapsedMs))}</small>` : ''}`; list.append(item); });
  details.append(list); root.append(details, diagnosticElement('p', '检测完成：请立即前往服务商后台撤销本次使用的临时 Key。', 'detect-revoke-hint'));
}
function renderDetect() {
  if (!$('detectView') || $('detectView').hidden) return;
  const ids = detectIds();
  detectState.probes = detectState.running && !detectState.probes.length ? ids.map(id => ({ id, label: detectProbeLabels[id], status: 'pending', score: 0 })) : detectState.probes;
  renderDetectModels(); renderDetectProbes(); renderDetectResult(detectState.result);
  const finished = detectState.probes.filter(p => !['pending', 'running'].includes(p.status)).length;
  const percent = detectState.probes.length ? Math.round(finished / detectState.probes.length * 100) : 0;
  $('detectSubmit').disabled = detectState.running || !detectState.model || !detectState.models.length;
  $('detectSubmit').textContent = detectState.running ? '检测中…' : `▷ 开始检测${detectState.model ? ` · ${detectState.model}` : ''}`;
  $('detectDiscover').disabled = detectState.running || !detectValid();
  $('detectProtocol').value = detectState.protocol;
  document.querySelectorAll('.detect-mode').forEach(button => { const active = button.dataset.detectMode === detectState.mode; button.classList.toggle('active', active); button.disabled = detectState.running; });
  $('detectProgress').hidden = !detectState.running;
  $('detectProbePanel').hidden = !detectState.running && !detectState.probes.length;
  $('detectProgressPercent').textContent = `${percent}%`; $('detectProgressBar').style.width = `${percent}%`;
  $('detectProgressMeta').textContent = `已完成 ${finished}/${detectState.probes.length} 项探针`;
  $('detectProgressTitle').textContent = detectState.model ? `正在检测模型 ${detectState.model}` : '正在运行探针';
  $('detectFootnote').hidden = Boolean(detectState.models.length);
}
async function discoverDetectModels() {
  if (!detectValid() || detectState.running) return;
  detectError(''); resetDetectModels();
  const siteUrl = detectUrlValue($('detectSiteUrl').value), apiKey = $('detectApiKey').value.trim();
  $('detectDiscover').disabled = true; $('detectDiscover').textContent = '正在探测…';
  try {
    const data = await call('/api/credibility-test/models', { method: 'POST', timeoutMs: 45000, headers: detectHeaders(), body: JSON.stringify({ siteUrl, apiKey, protocol: detectState.protocol }) });
    detectState.siteUrl = siteUrl; detectState.apiKey = apiKey; detectState.resolvedProtocol = data.protocol || ''; detectState.models = Array.isArray(data.models) ? data.models : []; detectState.model = detectState.models[0]?.id || '';
    if (!detectState.models.length) detectError('未发现模型。请检查 URL、协议和 API Key 是否正确。');
  } catch (error) { detectError(`模型探测失败：${error.message}`); }
  finally { $('detectDiscover').disabled = false; $('detectDiscover').textContent = '⌕ 探测 URL 全部模型'; renderDetect(); }
}
function applyDetectEvent(event) {
  if (event.type === 'probe_start') {
    const probe = detectState.probes.find(item => item.id === event.id); if (probe) probe.status = 'running';
  } else if (event.type === 'probe' && event.probe) {
    const index = detectState.probes.findIndex(item => item.id === event.probe.id); if (index >= 0) detectState.probes[index] = event.probe; else detectState.probes.push(event.probe);
  } else if (event.type === 'done') { detectState.result = event.result || null; detectState.running = false; detectState.controller = null; }
  renderDetect();
}
async function startDetect(event) {
  event?.preventDefault();
  if (detectState.running || !detectState.model || !detectState.models.length) return;
  const siteUrl = detectUrlValue($('detectSiteUrl').value), apiKey = $('detectApiKey').value.trim();
  if (!detectValid()) { detectError('请输入有效的 HTTPS/HTTP 地址和 API Key。'); return; }
  detectError(''); detectState.siteUrl = siteUrl; detectState.apiKey = apiKey; detectState.result = null; detectState.probes = detectIds().map(id => ({ id, label: detectProbeLabels[id], status: 'pending', score: 0 })); detectState.running = true; detectState.controller = new AbortController(); renderDetect();
  try {
    const timeout = AbortSignal.timeout(detectState.mode === 'fast' ? 180000 : 480000); const signal = AbortSignal.any([detectState.controller.signal, timeout]);
    const response = await fetch('/api/credibility-test/stream', { method: 'POST', headers: detectHeaders(), body: JSON.stringify({ siteUrl, apiKey, model: detectState.model, testMode: detectState.mode, protocol: detectState.protocol === 'auto' ? (detectState.resolvedProtocol || 'auto') : detectState.protocol }), signal });
    if (!response.ok) { const body = await response.json().catch(() => ({})); throw Error(body.error || `请求失败 (${response.status})`); }
    const reader = response.body?.getReader(); if (!reader) throw Error('浏览器不支持读取检测流');
    const decoder = new TextDecoder(); let buffer = '';
    const consume = frame => { const lines = frame.split(/\r?\n/); for (const line of lines) { if (!line.startsWith('data:')) continue; const text = line.slice(5).trim(); if (!text) continue; try { applyDetectEvent(JSON.parse(text)); } catch {} } };
    while (true) { const { done, value } = await reader.read(); if (done) break; buffer += decoder.decode(value, { stream: true }); const frames = buffer.split(/\r?\n\r?\n/); buffer = frames.pop() || ''; frames.forEach(consume); }
    if (buffer.trim()) consume(buffer);
    if (detectState.running) { detectState.running = false; detectError('检测流已结束，但未收到汇总结果。请稍后重试。'); }
  } catch (error) {
    if (detectState.controller?.signal.aborted) detectError('检测已取消。请前往服务商后台撤销本次使用的临时 Key。');
    else if (error?.name === 'TimeoutError') detectError('检测超时。目标接口响应过慢，请改用快速检测或稍后重试。');
    else detectError(`检测失败：${error.message}`);
    detectState.running = false; detectState.controller = null;
  } finally { renderDetect(); }
}
function cancelDetect() { detectState.controller?.abort(); detectState.running = false; detectState.controller = null; renderDetect(); }
if ($('detectForm')) {
  $('detectForm').addEventListener('submit', startDetect);
  $('detectDiscover').addEventListener('click', discoverDetectModels);
  $('detectCancel').addEventListener('click', cancelDetect);
  $('detectProtocol').addEventListener('change', event => { detectState.protocol = event.target.value; resetDetectModels(); renderDetect(); });
  document.querySelectorAll('.detect-mode').forEach(button => button.addEventListener('click', () => { detectState.mode = button.dataset.detectMode; detectState.probes = []; renderDetect(); }));
  ['detectSiteUrl', 'detectApiKey'].forEach(id => $(id).addEventListener('input', () => { resetDetectModels(); detectError(''); renderDetect(); }));
}

const claudeState = { accounts: [], activeId: null, busy: false, balances: new Map(), pending: new Set(), pings: new Map(), pinging: new Set(), filter: 'all', sort: 'default', detailId: null, requests: [], loadedBalances: false };
function claudeError(message) { $('claudeError').textContent = message || ''; $('claudeError').hidden = !message; }
function setNav(view) {
  document.querySelectorAll('[data-nav]').forEach(link => {
    const current = link.dataset.nav === view;
    link.classList.toggle('active', current);
    if (current) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  });
}
const claudeAuthLabel = a => a.authScheme === 'x-api-key' ? 'x-api-key' : 'Bearer';
function claudeBalanceMarkup(a) {
  const b = claudeState.balances.get(a.id), busy = claudeState.pending.has(a.id), failed = b && b.status !== 'ok';
  const meta = busy ? '正在更新，保留上次结果…' : failed ? b.error || '余额接口不可用' : b ? `余额 · ${time(b.checkedAt || b.fetchedAt)}${b.keyRole === 'fallback' ? ' · 备用 Key' : ''}` : '可用余额';
  return `<div class="balance-top"><div class="balance-number ${b?.status === 'ok' && b.balance <= 0 ? 'empty-balance' : ''}">${balanceValue(b)}</div><button class="refresh-one" data-claude-action="balance" data-id="${esc(a.id)}" aria-label="刷新 ${esc(a.name)} 的余额" title="刷新余额" ${busy ? 'disabled' : ''}>↻</button></div><p class="balance-meta ${failed && !busy ? 'error' : ''}" title="${esc(meta)}">${esc(meta)}</p>`;
}
function renderClaudeOverview() {
  const active = claudeState.accounts.find(a => a.id === claudeState.activeId);
  $('claudeCount').textContent = claudeState.accounts.length;
  const results = claudeState.accounts.map(a => claudeState.balances.get(a.id));
  const success = results.filter(b => b?.status === 'ok').length;
  const errors = results.filter(b => b && b.status !== 'ok').length;
  const pending = results.length - success - errors;
  $('claudeSummary').textContent = claudeState.accounts.length
    ? `${active ? `当前 ${active.name} · ` : ''}余额可查 ${success} · 异常 ${errors}${pending ? ` · 待查询 ${pending}` : ''}`
    : '暂无线路';
}
function renderClaude() {
  renderClaudeOverview();
  const list = $('claudeList');
  const query = $('claudeSearch').value.trim().toLowerCase();
  const sortMode = claudeState.sort || 'default';
  const items = claudeState.accounts.filter(a => {
    const b = claudeState.balances.get(a.id);
    return (!query || `${a.name}\n${a.baseUrl}`.toLowerCase().includes(query)) &&
      (claudeState.filter === 'all' || (claudeState.filter === 'empty' ? b?.status === 'ok' && b.balance <= 0 : b && b.status !== 'ok'));
  }).sort((x, y) => {
    const activeDiff = Number(y.id === claudeState.activeId) - Number(x.id === claudeState.activeId);
    if (activeDiff !== 0) return activeDiff;
    if (sortMode === 'latency') {
      const px = claudeState.pings.get(x.id), py = claudeState.pings.get(y.id);
      const okX = px && ['ok', 'reachable', 'fallback_ok'].includes(px.status) && Number.isFinite(px.latencyMs) ? px.latencyMs : Number.POSITIVE_INFINITY;
      const okY = py && ['ok', 'reachable', 'fallback_ok'].includes(py.status) && Number.isFinite(py.latencyMs) ? py.latencyMs : Number.POSITIVE_INFINITY;
      if (okX !== okY) return okX - okY;
    } else if (sortMode === 'balance') {
      const bx = claudeState.balances.get(x.id), by = claudeState.balances.get(y.id);
      const vx = bx?.status === 'ok' && Number.isFinite(bx.balance) ? bx.balance : Number.NEGATIVE_INFINITY;
      const vy = by?.status === 'ok' && Number.isFinite(by.balance) ? by.balance : Number.NEGATIVE_INFINITY;
      if (vx !== vy) return vy - vx;
    } else if (sortMode === 'name') {
      return String(x.name || '').localeCompare(String(y.name || ''), 'zh-CN');
    }
    return 0;
  });
  if (!items.length) {
    list.innerHTML = claudeState.accounts.length
      ? '<div class="empty"><strong>没有符合条件的线路</strong>换个关键词，或选择“全部”查看。</div>'
      : '<div class="empty"><strong>还没有 Claude 线路</strong>点击“新增线路”手动添加，或“从 Cockpit 导入”把已有账号带过来。</div>';
  } else list.innerHTML = items.map(a => {
    const current = a.id === claudeState.activeId;
    const link = officialUrl(a);
    const pingPill = renderPingPill(claudeState.pings.get(a.id), claudeState.pinging.has(a.id), 'claude', a.id, a.name);
    return `<article class="route ${current ? 'current' : ''}" data-claude-route="${esc(a.id)}"><div class="route-head"><span class="route-avatar">${esc(Array.from(a.name)[0]?.toUpperCase() || 'C')}</span><div class="route-title"><h3 class="route-name" title="${esc(a.name)}">${esc(a.name)}</h3><span class="route-state">${current ? 'Claude 当前线路' : '可切换线路'}</span></div>${link ? `<a class="official-link" href="${esc(link)}" target="_blank" rel="noopener noreferrer" aria-label="打开 ${esc(a.name)} 官网">官网 ↗</a>` : ''}</div><p class="mono muted url route-url" title="${esc(a.baseUrl)}">${esc(a.baseUrl)}</p><div class="key-row"><p class="mono key-preview">${esc(a.keyPreview)} · ${claudeAuthLabel(a)}${a.hasFallbackKey ? ' · 含备用 Key' : ''}${a.source === 'cockpit' ? ' · 来自 Cockpit' : ''}</p>${pingPill}</div><div class="route-balance">${claudeBalanceMarkup(a)}</div><div class="route-actions"><button class="button subtle" data-claude-action="iqtest" data-id="${esc(a.id)}">智商测试</button><button class="button subtle" data-claude-action="detail" data-id="${esc(a.id)}">详情</button><button class="button subtle" data-claude-action="duplicate" data-id="${esc(a.id)}" title="复制此站点配置并填入新 Key">复制</button><button class="button subtle" data-claude-action="edit" data-id="${esc(a.id)}">编辑</button><button class="button subtle danger" data-claude-action="remove" data-id="${esc(a.id)}">删除</button><button class="button switch" data-claude-action="activate" data-id="${esc(a.id)}" ${current || claudeState.busy ? 'disabled' : ''}>${current ? '✓ 使用中' : '切换线路 →'}</button></div></article>`;
  }).join('');
  if (claudeState.detailId) renderClaudeDetail();
}
function applyClaudeStore(data) {
  claudeState.accounts = Array.isArray(data.accounts) ? data.accounts : [];
  claudeState.activeId = data.activeId || null;
  const ids = new Set(claudeState.accounts.map(a => a.id));
  for (const id of claudeState.balances.keys()) if (!ids.has(id)) claudeState.balances.delete(id);
  for (const id of claudeState.pings.keys()) if (!ids.has(id)) claudeState.pings.delete(id);
  renderClaude();
}
async function loadClaude() {
  try { claudeError(''); applyClaudeStore(await call('/api/claude/routes')); }
  catch (error) { claudeError(error.message); }
}
async function loadClaudeBalance(id, force = false) {
  claudeState.pending.add(id); renderClaude();
  try {
    const result = await call(`/api/claude/routes/${encodeURIComponent(id)}/balance`, { method: force ? 'POST' : 'GET', timeoutMs: 45000 });
    claudeState.balances.set(id, result);
    return result;
  } catch (error) {
    const result = { id, status: 'error', error: error.message };
    claudeState.balances.set(id, result);
    return result;
  } finally { claudeState.pending.delete(id); renderClaude(); }
}
async function loadClaudeBalances(force = false) {
  claudeState.accounts.forEach(a => claudeState.pending.add(a.id)); renderClaude();
  try {
    const data = await call('/api/claude/balances', { method: force ? 'POST' : 'GET', timeoutMs: 90000 });
    for (const b of data.balances || []) if (b && typeof b.id === 'string') claudeState.balances.set(b.id, b);
    claudeState.loadedBalances = true;
  } catch (error) { claudeError(`余额查询失败：${error.message}`); }
  finally { claudeState.pending.clear(); renderClaude(); }
}
async function loadClaudeDiagnostics() {
  if (!claudeState.detailId) return;
  try {
    const data = await call(`/api/claude/diagnostics?routeId=${encodeURIComponent(claudeState.detailId)}&limit=50`);
    claudeState.requests = Array.isArray(data.requests) ? data.requests : [];
  } catch (error) { claudeState.requests = []; toast(`读取请求记录失败：${error.message}`); }
  renderClaudeDetail();
}
const claudeOutcome = value => ({ pending: '进行中', completed: '完成', upstream_status: '上游返回错误', stream_error: '传输中断', upstream_error: '上游连接失败', client_disconnected: '客户端已关闭' }[value] || value || '未记录');
const tokens = value => value == null ? '—' : Number(value).toLocaleString('en-US');
function renderClaudeDetail() {
  const a = claudeState.accounts.find(item => item.id === claudeState.detailId);
  if (!a) { closeClaudeDetail(); return; }
  const current = a.id === claudeState.activeId, b = claudeState.balances.get(a.id), link = officialUrl(a);
  $('claudeDetailTitle').textContent = a.name;
  $('claudeDetailUrl').textContent = a.baseUrl;
  $('claudeDetailState').textContent = current ? 'Claude 当前线路' : '可切换线路';
  $('claudeDetailState').classList.toggle('current-detail-state', current);
  $('claudeDetailActivate').disabled = current || claudeState.busy;
  $('claudeDetailActivate').textContent = current ? '✓ 使用中' : '切换线路 →';
  $('claudeDetailOfficial').hidden = !link; if (link) $('claudeDetailOfficial').href = link;
  $('claudeDetailBalance').innerHTML = claudeState.pending.has(a.id) ? '正在查询…' : b?.status === 'ok' ? balanceValue(b) : esc(b ? b.error || '余额接口不可用' : '等待查询');
  $('claudeDetailKey').textContent = `${a.keyPreview}${a.hasFallbackKey ? ` · 备用 ${a.fallbackKeyPreview}` : ''}`;
  $('claudeDetailBalancePath').textContent = a.balancePath || '默认接口 /v1/usage';
  $('claudeDetailAuth').textContent = claudeAuthLabel(a);
  const mappings = a.modelMappings || [];
  $('claudeDetailMappings').textContent = mappings.length ? `${mappings.length} 条改写` : '无改写';
  $('claudeDetailMappingList').hidden = !mappings.length;
  $('claudeDetailMappingList').textContent = mappings.map(m => `${m.from} → ${m.to}`).join(' · ');
  $('claudeDetailModels').textContent = a.models.length ? `声明模型：${a.models.join(' · ')}` : '未声明模型，请求按原样转发。';
  const requests = claudeState.requests.filter(r => r.routeId === a.id);
  $('claudeDetailRequestCount').textContent = `${requests.length} 条`;
  $('claudeHistoryCount').textContent = `${requests.length} 条`;
  const latest = requests[0];
  $('claudeDetailLatestTime').textContent = latest ? `${time(latest.startedAt)} · ${claudeOutcome(latest.outcome)}` : '暂无记录';
  $('claudeDetailFirstToken').textContent = duration(latest?.timing?.firstTokenMs);
  $('claudeDetailFirstByte').textContent = duration(latest?.timing?.firstByteMs);
  $('claudeDetailTotal').textContent = duration(latest?.timing?.totalMs);
  $('claudeDetailRequestedModel').textContent = latest?.requestedModel ? `${latest.requestedModel}${latest.mappedModel ? ` → ${latest.mappedModel}` : ''}` : '未记录';
  $('claudeDetailUpstreamModel').textContent = latest ? latest.upstreamModel || '未识别' : '等待上游响应';
  $('claudeDetailInputTokens').textContent = tokens(latest?.usage?.inputTokens);
  $('claudeDetailOutputTokens').textContent = tokens(latest?.usage?.outputTokens);
  $('claudeDetailRows').innerHTML = requests.length ? requests.map(r => `<tr><td>${esc(time(r.startedAt))}<small class="mono">${esc(r.method)} ${esc(r.path)}</small></td><td class="mono">${esc(r.requestedModel || '—')}${r.mappedModel ? `<small>映射为 ${esc(r.mappedModel)}</small>` : ''}</td><td class="mono">${esc(r.upstreamModel || '—')}</td><td>${r.stream ? '流式' : '非流式'}</td><td>${duration(r.timing?.upstreamHeadersMs)}</td><td>${duration(r.timing?.firstByteMs)}</td><td>${duration(r.timing?.firstTokenMs)}</td><td>${duration(r.timing?.totalMs)}</td><td>${tokens(r.usage?.inputTokens)} / ${tokens(r.usage?.outputTokens)}</td><td class="${r.outcome === 'completed' ? 'ok-text' : r.outcome === 'pending' ? '' : 'danger-text'}">${esc(claudeOutcome(r.outcome))}${r.status ? ` · ${esc(r.status)}` : ''}${r.error ? `<small>${esc(r.error)}</small>` : ''}</td></tr>`).join('')
    : '<tr><td class="table-empty" colspan="10">还没有经过本项目的 Claude 请求。确认 ANTHROPIC_BASE_URL 指向上方的 /claude 地址。</td></tr>';
}
function openClaudeDetail(id, { replace = false } = {}) {
  claudeState.detailId = id; claudeState.requests = [];
  const hash = `#claude-route=${encodeURIComponent(id)}`;
  if (location.hash !== hash) history[replace ? 'replaceState' : 'pushState'](null, '', hash);
  $('claudeHome').hidden = true; $('claudeDetail').hidden = false;
  renderClaudeDetail(); window.scrollTo(0, 0);
  requestAnimationFrame(() => $('claudeDetailBack').focus());
  loadClaudeDiagnostics();
  if (!claudeState.balances.has(id)) loadClaudeBalance(id);
}
function closeClaudeDetail() {
  claudeState.detailId = null;
  $('claudeDetail').hidden = true; $('claudeHome').hidden = false;
  if (location.hash !== '#claude') history.pushState(null, '', '#claude');
}
async function showClaude(detailId = null) {
  state.detailId = null;
  if (routeModelState.routeId) resetRouteModels(null);
  $('homeHeading').hidden = true; $('homeView').hidden = true; $('detailView').hidden = true; $('detectView').hidden = true; $('claudeView').hidden = false; setNav('claude');
  $('claudeProxyUrl').textContent = `${location.origin}/claude`;
  if (!detailId) { claudeState.detailId = null; $('claudeDetail').hidden = true; $('claudeHome').hidden = false; window.scrollTo(0, 0); }
  await loadClaude();
  if (detailId) {
    if (claudeState.accounts.some(a => a.id === detailId)) openClaudeDetail(detailId, { replace: true });
    else { history.replaceState(null, '', '#claude'); showClaude(); return; }
  }
  if (!claudeState.loadedBalances) loadClaudeBalances();
}
async function claudeRun(task) {
  if (claudeState.busy) return;
  claudeState.busy = true;
  renderClaude();
  try { claudeError(''); await task(); } catch (error) { claudeError(error.message); toast(error.message); } finally { claudeState.busy = false; renderClaude(); }
}
// 新增/编辑线路时先探测 Key 实际能用的模型，再让用户点选或一键自动映射。
const probeState = { models: [], suggestions: [], picked: '', busy: false, generation: 0 };
const probeStatusLabel = { ok: '可用', rate_limited: '限流', missing: '不存在', denied: '无权限', timeout: '超时', error: '异常', unprobed: '未探活' };
function resetProbePanel() {
  probeState.models = []; probeState.suggestions = []; probeState.picked = ''; probeState.busy = false; probeState.generation += 1;
  $('probeResult').hidden = true; $('probeError').hidden = true; $('probeError').textContent = '';
  $('probeModelsGrid').innerHTML = ''; $('probeMapPreview').innerHTML = ''; $('probeMeta').textContent = '';
  $('probeModels').disabled = false; $('probeModels').textContent = '⌕ 探测可用模型';
}
function renderProbeResult() {
  const ok = probeState.models.filter(m => m.status === 'ok').length;
  const limited = probeState.models.filter(m => m.status === 'rate_limited').length;
  $('probeMeta').textContent = `共 ${probeState.models.length} 个模型 · 可用 ${ok}${limited ? ` · 限流 ${limited}` : ''}${probeState.picked ? ` · 已选 ${probeState.picked}` : ' · 点选一个作为映射目标'}`;
  $('probeModelsGrid').innerHTML = probeState.models.map(model => {
    const title = `${model.id}${model.latencyMs ? ` · ${model.latencyMs}ms` : ''}${model.error ? ` · ${model.error}` : ''}`;
    return `<span class="probe-model ${esc(model.status)} ${model.id === probeState.picked ? 'active' : ''}" data-probe-model="${esc(model.id)}" title="${esc(title)}" role="button" tabindex="0"><i class="dot"></i><span class="name">${esc(model.id)}</span><span class="small muted">${esc(probeStatusLabel[model.status] || model.status)}</span></span>`;
  }).join('');
  $('probeMapPreview').innerHTML = probeState.suggestions.length
    ? `<div>自动映射建议（点“⚡ 自动映射”写入下方文本框）：</div>${probeState.suggestions.map(item => `<div><code>${esc(item.from)}</code> → <code>${esc(item.to)}</code> <span class="small muted">${esc(probeStatusLabel[item.status] || item.status)}</span></div>`).join('')}`
    : '<div class="warn-line">没有可用的同族模型，未生成映射建议。可在上方点选一个模型手动写入。</div>';
  $('probeResult').hidden = false;
}
async function runProbeModels() {
  if (probeState.busy) return;
  const baseUrl = $('modalBaseUrl').value.trim(), apiKey = $('modalApiKey').value.trim(), routeId = $('modalId').value;
  if (!baseUrl) { $('probeError').textContent = '先填写 API 地址'; $('probeError').hidden = false; return; }
  if (!apiKey && !routeId) { $('probeError').textContent = '先填写主 API Key'; $('probeError').hidden = false; return; }
  const generation = ++probeState.generation;
  probeState.busy = true; $('probeModels').disabled = true; $('probeModels').textContent = '正在探测…';
  $('probeError').hidden = true; $('probeResult').hidden = true;
  try {
    const current = $('modalModelMappings').value.split(/\r?\n/).map(line => line.split(/=>|->|=/)[0].trim()).filter(Boolean);
    const data = await call('/api/claude/probe-models', { method: 'POST', timeoutMs: 180000, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl, apiKey, routeId, authScheme: $('modalAuthScheme').value, clientModels: current }) });
    if (generation !== probeState.generation) return;
    probeState.models = Array.isArray(data.models) ? data.models : [];
    probeState.suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
    probeState.picked = probeState.models.find(m => m.status === 'ok')?.id || '';
    renderProbeResult();
    if (!probeState.models.length) { $('probeError').textContent = '上游没有返回任何模型'; $('probeError').hidden = false; }
  } catch (error) {
    if (generation === probeState.generation) { $('probeError').textContent = `探测失败：${error.message}`; $('probeError').hidden = false; }
  } finally {
    if (generation === probeState.generation) { probeState.busy = false; $('probeModels').disabled = false; $('probeModels').textContent = '⌕ 重新探测'; }
  }
}
function applyProbeMappings() {
  if (!probeState.suggestions.length) { $('probeError').textContent = '还没有可用的映射建议，先探测模型'; $('probeError').hidden = false; return; }
  $('modalModelMappings').value = probeState.suggestions.map(item => `${item.from} => ${item.to}`).join('\n');
  toast(`已写入 ${probeState.suggestions.length} 条映射`);
}
function openClaudeEditor(id = '') {
  const a = claudeState.accounts.find(item => item.id === id);
  $('modalForm').reset(); $('formError').hidden = true;
  $('modalForm').dataset.kind = 'claude';
  $('modalId').value = id; $('modalTitle').textContent = id ? '编辑 Claude 线路' : '新增 Claude 线路';
  for (const [field, prop] of [['modalName','name'], ['modalBaseUrl','baseUrl'], ['modalOfficialUrl','officialUrl'], ['modalBalancePath','balancePath']]) $(field).value = a?.[prop] || '';
  $('modalAccountToken').value = ''; $('modalAccountUserId').value = a?.accountUserId || '';
  $('modalAccountToken').placeholder = a?.hasAccountToken ? '已设置，留空保留' : 'New API 系统访问令牌 nap_…';
  $('modalBaseUrl').placeholder = 'https://example.com（不需要 /v1）';
  $('modalAuthRow').hidden = false; $('modalAuthScheme').value = a?.authScheme === 'x-api-key' ? 'x-api-key' : 'bearer';
  $('modalMappingRow').hidden = false; $('modalModelMappings').value = (a?.customModelMappings || []).map(m => `${m.from} => ${m.to}`).join('\n');
  resetProbePanel();
  $('modalApiKey').required = !id; $('modalFallbackApiKey').disabled = false;
  $('allowCrossOriginBalance').checked = a?.allowCrossOriginBalance === true;
  $('clearFallbackRow').hidden = !a?.hasFallbackKey;
  updateCrossOriginWarning();
  $('modal').showModal(); $('modalName').focus();
}
async function submitClaudeEditor(submit) {
  const id = $('modalId').value;
  const body = { name: $('modalName').value.trim(), baseUrl: $('modalBaseUrl').value.trim(), authScheme: $('modalAuthScheme').value, officialUrl: $('modalOfficialUrl').value.trim(), balancePath: $('modalBalancePath').value.trim(), allowCrossOriginBalance: $('allowCrossOriginBalance').checked, customModelMappings: $('modalModelMappings').value, accountUserId: $('modalAccountUserId').value.trim() };
  const accountToken = $('modalAccountToken').value.trim();
  if (accountToken) body.accountToken = accountToken;
  if (!body.name) { $('modalName').focus(); return; }
  const primary = $('modalApiKey').value.trim(), fallback = $('modalFallbackApiKey').value.trim();
  if (!id || primary) body.apiKey = primary;
  if ($('clearFallback').checked) body.fallbackApiKey = '';
  else if (!id || fallback) body.fallbackApiKey = fallback;
  submit.disabled = true; $('formError').hidden = true;
  try {
    const result = await call(id ? `/api/claude/routes/${encodeURIComponent(id)}` : '/api/claude/routes', { method: id ? 'PUT' : 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!result.account || typeof result.account.id !== 'string') throw Error('保存响应缺少线路标识');
    applyClaudeStore(result); $('modal').close(); toast(id ? 'Claude 线路已更新' : 'Claude 线路已添加');
    loadClaudeBalance(result.account.id, true);
  } catch (error) { $('formError').textContent = error.message; $('formError').hidden = false; }
  finally { submit.disabled = false; }
}
async function claudeActivate(id) {
  const account = claudeState.accounts.find(a => a.id === id);
  await claudeRun(async () => {
    applyClaudeStore(await call(`/api/claude/routes/${encodeURIComponent(id)}/activate`, { method: 'POST' }));
    toast(`Claude 已切换到 ${account?.name || '所选线路'}`);
  });
}
async function claudeRemove(id) {
  const account = claudeState.accounts.find(a => a.id === id);
  if (!confirm(`删除 Claude 线路“${account?.name || id}”？${id === claudeState.activeId ? '删除后将自动选中列表中的第一条线路。' : ''}`)) return;
  await claudeRun(async () => {
    applyClaudeStore(await call(`/api/claude/routes/${encodeURIComponent(id)}`, { method: 'DELETE' }));
    claudeState.balances.delete(id);
    if (claudeState.detailId === id) closeClaudeDetail();
    toast('Claude 线路已删除');
  });
}
function duplicateClaudeRoute(sourceId) {
  const a = claudeState.accounts.find(item => item.id === sourceId);
  if (!a) return;
  openClaudeEditor('');
  $('modalTitle').textContent = '复制并新建 Claude 线路';
  $('modalName').value = `${a.name} 副本`.slice(0, 120);
  $('modalBaseUrl').value = a.baseUrl || '';
  $('modalOfficialUrl').value = a.officialUrl || '';
  $('modalBalancePath').value = a.balancePath || '';
  $('modalAccountUserId').value = a.accountUserId || '';
  $('modalAuthScheme').value = a.authScheme === 'x-api-key' ? 'x-api-key' : 'bearer';
  $('modalModelMappings').value = (a.customModelMappings || []).map(m => `${m.from} => ${m.to}`).join('\n');
  $('allowCrossOriginBalance').checked = a.allowCrossOriginBalance === true;
  updateCrossOriginWarning();
  $('modalApiKey').focus();
}

async function pingOneClaude(id) {
  if (claudeState.pinging.has(id)) return;
  claudeState.pinging.add(id);
  renderClaude();
  try {
    const result = await call(`/api/claude/routes/${encodeURIComponent(id)}/ping`, { method: 'POST', timeoutMs: 15000 });
    claudeState.pings.set(id, result);
    return result;
  } catch (error) {
    const failed = { id, status: 'error', error: error.message };
    claudeState.pings.set(id, failed);
    return failed;
  } finally {
    claudeState.pinging.delete(id);
    renderClaude();
  }
}

async function pingAllClaude() {
  const btn = $('claudePingAll');
  if (!claudeState.accounts.length) { toast('暂无 Claude 线路可测速'); return; }
  btn.disabled = true;
  claudeState.accounts.forEach(a => claudeState.pinging.add(a.id));
  renderClaude();
  try {
    const data = await call('/api/claude/ping', { method: 'POST', timeoutMs: 45000 });
    for (const item of data.pings || []) {
      if (item && typeof item.id === 'string') claudeState.pings.set(item.id, item);
    }
    const okCount = (data.pings || []).filter(p => ['ok', 'reachable', 'fallback_ok'].includes(p.status)).length;
    toast(`Claude 测速完成：${okCount}/${claudeState.accounts.length} 条可用`);
  } catch (error) {
    toast(`Claude 批量测速失败：${error.message}`);
  } finally {
    claudeState.pinging.clear();
    btn.disabled = false;
    renderClaude();
  }
}

$('claudeSearch').addEventListener('input', renderClaude);
$('claudeSearch').addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('claudeSearch').value) {
    event.preventDefault();
    $('claudeSearch').value = '';
    renderClaude();
  }
});
$('claudeSort').addEventListener('change', event => { claudeState.sort = event.target.value || 'default'; renderClaude(); });
$('claudePingAll').addEventListener('click', pingAllClaude);
document.addEventListener('keydown', event => {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
  const activeTag = document.activeElement?.tagName;
  if (activeTag && ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag)) return;
  if ($('modal')?.open || $('iqBatchModal')?.open) return;
  if (!$('claudeView').hidden && $('claudeDetail').hidden) {
    event.preventDefault();
    $('claudeSearch').focus();
  } else if (!$('homeView').hidden) {
    event.preventDefault();
    $('search').focus();
  }
});
document.querySelectorAll('[data-claude-filter]').forEach(button => button.addEventListener('click', () => {
  claudeState.filter = button.dataset.claudeFilter;
  document.querySelectorAll('[data-claude-filter]').forEach(b => { b.classList.toggle('selected', b === button); b.setAttribute('aria-pressed', String(b === button)); });
  renderClaude();
}));
$('claudeList').addEventListener('click', async event => {
  const button = event.target.closest('button[data-claude-action]');
  if (!button || button.disabled) return;
  const { id, claudeAction: action } = button.dataset;
  if (action === 'iqtest') { openIqTest('claude', id); return; }
  if (action === 'detail') openClaudeDetail(id);
  if (action === 'duplicate') { duplicateClaudeRoute(id); return; }
  if (action === 'ping') { await pingOneClaude(id); return; }
  if (action === 'edit') openClaudeEditor(id);
  if (action === 'activate') claudeActivate(id);
  if (action === 'remove') claudeRemove(id);
  if (action === 'balance') { const result = await loadClaudeBalance(id, true); toast(result.status === 'ok' ? '余额已更新' : `余额查询失败：${result.error || '接口不可用'}`); }
});
$('claudeAdd').addEventListener('click', () => openClaudeEditor());
$('probeModels').addEventListener('click', runProbeModels);
// 填完地址和 Key 后自动探一次，省掉手动点按钮。
for (const field of ['modalApiKey', 'modalBaseUrl']) {
  $(field).addEventListener('change', () => {
    if ($('modalForm').dataset.kind !== 'claude') return;
    if (!$('modalBaseUrl').value.trim()) return;
    if (!$('modalApiKey').value.trim() && !$('modalId').value) return;
    if (probeState.busy) return;
    runProbeModels();
  });
}
$('probeAutoMap').addEventListener('click', applyProbeMappings);
$('probeModelsGrid').addEventListener('click', event => {
  const chip = event.target.closest('[data-probe-model]');
  if (!chip) return;
  const model = probeState.models.find(item => item.id === chip.dataset.probeModel);
  if (!model) return;
  probeState.picked = model.id;
  const lines = $('modalModelMappings').value.split(/\r?\n/).filter(line => line.trim());
  const from = $('modalName').value.trim() || 'claude-opus-5-5';
  if (!lines.length) $('modalModelMappings').value = `${from} => ${model.id}`;
  else toast(`已选 ${model.id}，可手动补到映射文本框`);
  renderProbeResult();
});
$('claudeRefreshAll').addEventListener('click', async () => {
  $('claudeRefreshAll').disabled = true;
  try {
    await loadClaudeBalances(true);
    const errors = claudeState.accounts.filter(a => claudeState.balances.get(a.id)?.status !== 'ok').length;
    toast(errors ? `查询结束，${errors} 条线路未能获取余额，可筛选“查询异常”查看` : '全部余额已更新');
  } finally { $('claudeRefreshAll').disabled = false; }
});
$('claudeDetailBack').addEventListener('click', closeClaudeDetail);
$('claudeDetailEdit').addEventListener('click', () => { if (claudeState.detailId) openClaudeEditor(claudeState.detailId); });
$('claudeDetailActivate').addEventListener('click', () => { if (claudeState.detailId) claudeActivate(claudeState.detailId); });
setInterval(() => { if (document.visibilityState === 'visible' && claudeState.detailId && !$('claudeView').hidden) loadClaudeDiagnostics(); }, 10000);
$('claudeImport').addEventListener('click', () => claudeRun(async () => {
  const data = await call('/api/claude/import', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  applyClaudeStore(data);
  const { added, updated, skipped } = data.summary;
  toast(`导入完成：新增 ${added}，更新 ${updated}${skipped.length ? `，跳过 ${skipped.length}` : ''}`);
  if (!$('claudeCockpit').hidden) $('claudeCockpitPreview').click();
  loadClaudeBalances();
}));

// 智商测试：固定提示词，让线路生成一张青蛙踩滑板冲进森林的精细 SVG，
// 并在弹窗里渲染中转回传的 HTML。请求发给后端，Key 不进前端。
const IQ_PROMPT = '创建一个html内容是一张精细的 SVG 图片，画面是青蛙踩在滑板上往森林方向狂奔。你不能进行任何测试，不能调用skills，不能网络检索，不能调用子智能体，直接生成。只返回完整的 HTML 代码，HTML 内部用一张 SVG 承载画面，不要任何解释文字。';
const iqState = { kind: null, id: null, name: '', busy: false, models: [], model: '', effort: '', modelsLoading: false, abort: null };
// 默认测试配置：Opus 5.5 + 高智商档。线路没列出该模型时也照样作为默认值发出去，
// 由上游决定是否接受；下拉里会把它标成「默认」并置顶。
const IQ_DEFAULT_MODEL = 'claude-opus-5-5';
const IQ_DEFAULT_EFFORT = 'high';
// 兜底候选：线路模型列表里找不到默认模型时，按这些别名依次找同款 Opus 5.5。
const IQ_DEFAULT_MODEL_ALIASES = ['claude-opus-5-5', 'claude-opus-5.5', 'claude-opus-5-5-thinking', 'opus-5-5'];
function iqRoute(kind, id) {
  const list = kind === 'claude' ? claudeState.accounts : state.configs;
  return list.find(item => item.id === id) || null;
}
function iqRouteName(kind, id) {
  return iqRoute(kind, id)?.name || '该线路';
}
// 该线路已知的模型（保存过的列表 + 映射目标），先给下拉一个即时可用值。
function iqKnownModels(kind, id) {
  const route = iqRoute(kind, id);
  if (!route) return [];
  const models = Array.isArray(route.models) ? route.models : [];
  const mapped = (route.modelMappings || []).map(item => item?.from).filter(value => typeof value === 'string');
  return [...new Set([...models, ...mapped].filter(value => typeof value === 'string' && value.trim()))];
}
function iqModelsUrl(kind, id) {
  return kind === 'claude'
    ? `/api/claude/routes/${encodeURIComponent(id)}/models`
    : `/api/configs/${encodeURIComponent(id)}/models`;
}
// 在线路模型列表里挑出默认模型的实际写法；一个都没有时回落到 IQ_DEFAULT_MODEL。
// Codex 线路通常只挂 gpt-* 模型，硬塞 Opus 只会全线报错，所以那种情况退回「自动」。
function iqResolveDefaultModel(list, kind) {
  const ids = Array.isArray(list) ? list : [];
  const lower = new Map(ids.map(id => [String(id).toLowerCase(), id]));
  for (const alias of IQ_DEFAULT_MODEL_ALIASES) {
    const hit = lower.get(alias);
    if (hit) return hit;
  }
  // 再退一步：任何名字里同时含 opus 和 5-5/5.5 的模型都算 Opus 5.5。
  const fuzzy = ids.find(id => /opus/i.test(id) && /5[-.]5/.test(id));
  if (fuzzy) return fuzzy;
  if (kind === 'codex' && ids.length) return '';
  return IQ_DEFAULT_MODEL;
}
function renderIqModels() {
  const select = $('iqModel');
  const current = iqState.model;
  const list = iqState.models;
  const hasCurrent = list.includes(current);
  // 默认模型即使不在上游列表里也要能选中，否则用户没法用默认配置直接测。
  const options = ['<option value="">自动（线路首个模型）</option>'];
  if (current && !hasCurrent) {
    options.push(`<option value="${esc(current)}">${esc(current)}（默认）</option>`);
  }
  options.push(...list.map(id => `<option value="${esc(id)}">${esc(id)}${id === IQ_DEFAULT_MODEL ? '（默认）' : ''}</option>`));
  select.innerHTML = options.join('');
  select.value = current || '';
  select.disabled = iqState.busy || iqState.modelsLoading;
  $('iqModelRefresh').disabled = iqState.busy || iqState.modelsLoading;
  $('iqModelRefresh').textContent = iqState.modelsLoading ? '获取中…' : '刷新模型';
}
function iqModelHint(text) {
  $('iqModelHint').textContent = text || '';
}
// 拉取线路模型：Claude 走合并了上游列表的接口，Codex 线路走 /models。
async function loadIqModels() {
  if (!iqState.id) return;
  iqState.modelsLoading = true;
  renderIqModels();
  iqModelHint('正在获取模型列表…');
  try {
    if (iqState.kind === 'claude') {
      const data = await call(iqModelsUrl('claude', iqState.id), { timeoutMs: 45000 });
      const merged = [...new Set([...(data.models || []), ...iqKnownModels('claude', iqState.id)])];
      iqState.models = merged;
      iqModelHint(data.error ? `仅有本地记录（${merged.length}）· ${data.error}` : `共 ${merged.length} 个可用模型`);
    } else {
      const data = await call(`/api/configs/${encodeURIComponent(iqState.id)}/models`, { timeoutMs: 45000 });
      const merged = [...new Set([...(data.models || []).map(item => item.id).filter(Boolean), ...iqKnownModels('codex', iqState.id)])];
      iqState.models = merged;
      iqModelHint(merged.length ? `共 ${merged.length} 个模型` : '该线路未返回模型，将自动选择');
    }
  } catch (error) {
    iqState.models = iqKnownModels(iqState.kind, iqState.id);
    iqModelHint(iqState.models.length ? `获取失败，仅本地记录（${iqState.models.length}）：${error.message}` : `获取模型失败：${error.message}`);
  } finally {
    iqState.modelsLoading = false;
    renderIqModels();
  }
}
function openIqTest(kind, id) {
  iqState.kind = kind; iqState.id = id; iqState.name = iqRouteName(kind, id); iqState.busy = false;
  iqState.models = iqKnownModels(kind, id);
  // 默认 Opus 5.5 + high；模型名优先用线路列表里的实际写法。
  iqState.model = iqResolveDefaultModel(iqState.models, kind);
  iqState.effort = IQ_DEFAULT_EFFORT;
  $('iqModalTitle').textContent = `智商测试 · ${iqState.name}`;
  $('iqPrompt').textContent = IQ_PROMPT;
  $('iqMeta').textContent = `默认用 ${IQ_DEFAULT_MODEL} + ${IQ_DEFAULT_EFFORT} 档。请求会一直等到上游把完整内容写完（收到终止事件）才返回，中途不会被超时截断。`;
  $('iqStatus').textContent = '';
  $('iqError').hidden = true;
  $('iqProgress').hidden = true;
  $('iqResult').hidden = true;
  $('iqPreview').srcdoc = '';
  $('iqSource').textContent = '';
  $('iqContext').textContent = '';
  selectIqPane('iqResult', 'render');
  $('iqSend').disabled = false; $('iqSend').textContent = '▷ 发送测试';
  $('iqEffort').value = IQ_DEFAULT_EFFORT; $('iqEffort').disabled = false;
  renderIqModels();
  iqModelHint(iqState.models.length ? `已知 ${iqState.models.length} 个模型 · 默认 ${iqState.model}` : `正在获取模型… 默认 ${iqState.model}`);
  // show() 而不是 showModal()：非模态，测试期间页面照常可用，线路随时能切。
  iqDockHide();
  if (!$('iqModal').open) $('iqModal').show();
  loadIqModels();
}
// 从模型回复里抽出可渲染的 HTML：优先 ```html 代码块，其次裸 <svg>，否则原样。
function extractRenderableHtml(raw) {
  const text = String(raw || '');
  const fenced = text.match(/```(?:html|xml|svg)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : text.trim();
  if (/<html[\s>]/i.test(body)) return body;
  const svg = body.match(/<svg[\s\S]*<\/svg>/i)?.[0];
  if (svg && !/<\w+[\s\S]*<\/\w+>/.test(body.replace(svg, '').trim())) {
    return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;display:flex;align-items:center;justify-content:center;background:#0b1220}</style></head><body>${svg}</body></html>`;
  }
  return body;
}
// 生成请求不走 call()：call() 自带 AbortSignal.timeout 会到点掐断，
// 这里给足 20 分钟，并且只由用户手动取消（关弹窗/再点一次）中断。
const IQ_GENERATE_TIMEOUT_MS = 20 * 60 * 1000;
const IQ_EFFORT_LABELS = { minimal: '最低', low: '轻度', medium: '中', high: '高', xhigh: '极高', max: '最大' };
let iqProgressTimer = null;

// 「上下文」面板：把这次请求的全部上下文摊开给人看，
// 而不只是渲染结果。包含线路、模型、档位、提示词、耗时、用量与终止原因。
function iqContextText(kind, routeName, result, requestedModel, requestedEffort) {
  const lines = [];
  lines.push('=== 线路 ===');
  lines.push(`类型       ${kind === 'claude' ? 'Claude 线路' : 'Codex 线路'}`);
  lines.push(`名称       ${routeName || '—'}`);
  lines.push('');
  lines.push('=== 本次请求 ===');
  lines.push(`请求模型   ${requestedModel || '自动（线路首个模型）'}`);
  lines.push(`实际模型   ${result?.model || '—'}`);
  lines.push(`协议       ${result?.protocol || '—'}`);
  lines.push(`智商档位   ${requestedEffort ? `${IQ_EFFORT_LABELS[requestedEffort] || requestedEffort}（${requestedEffort}）` : '未指定（上游默认）'}`);
  if (result?.reasoningEffort) lines.push(`生效档位   ${result.reasoningEffort}`);
  if (result?.maxTokens) lines.push(`max_tokens ${result.maxTokens}`);
  lines.push(`是否流式   ${result?.streamed ? '是（SSE 累积）' : '否（整包 JSON）'}`);
  lines.push(`完成状态   ${result?.complete === false ? '未收到终止事件（内容可能不完整）' : '已收到终止事件'}`);
  lines.push(`终止原因   ${result?.finishReason || '—'}`);
  if (result?.warning) lines.push(`提示       ${result.warning}`);
  lines.push('');
  lines.push('=== 性能 ===');
  lines.push(`总耗时     ${duration(result?.elapsedMs)}`);
  lines.push(`首字等待   ${result?.ttftMs != null ? duration(result.ttftMs) : '—'}`);
  lines.push(`帧数       ${result?.chunks ?? '—'}`);
  lines.push(`字符数     ${String(result?.content || '').length}`);
  if (result?.usage) lines.push(`用量       ${JSON.stringify(result.usage)}`);
  lines.push('');
  lines.push('=== 提示词 ===');
  lines.push(IQ_PROMPT);
  lines.push('');
  lines.push('=== 返回内容（原始，未裁剪）===');
  lines.push(String(result?.content || '（空）'));
  return lines.join('\n');
}

// 结果区三个页签：渲染 / 源码 / 上下文。容器内只切 data-iq-pane 与对应面板。
function selectIqPane(containerId, pane) {
  const container = $(containerId);
  if (!container) return;
  container.querySelectorAll('.iq-tab').forEach(tab => {
    tab.classList.toggle('selected', tab.dataset.iqPane === pane);
  });
  container.querySelectorAll('[data-iq-pane-body]').forEach(body => {
    body.hidden = body.dataset.iqPaneBody !== pane;
  });
}
function bindIqPanes(containerId) {
  const container = $(containerId);
  if (!container) return;
  container.querySelectorAll('.iq-tab').forEach(tab => {
    tab.addEventListener('click', () => selectIqPane(containerId, tab.dataset.iqPane));
  });
}
function iqCopyText(text) {
  if (!text) return;
  if (navigator.clipboard?.writeText) { navigator.clipboard.writeText(text).then(() => toast('已复制'), () => toast('复制失败')); return; }
  const area = document.createElement('textarea');
  area.value = text; document.body.append(area); area.select();
  try { document.execCommand('copy'); toast('已复制'); } catch { toast('复制失败'); }
  area.remove();
}
function iqDownloadHtml(name, content) {
  const html = extractRenderableHtml(content || '');
  if (!html) { toast('没有可下载的内容'); return; }
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const safe = String(name || 'iq-test').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60);
  link.href = url; link.download = `${safe || 'iq-test'}.html`;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function iqProgressStart() {
  const startedAt = Date.now();
  $('iqProgress').hidden = false;
  $('iqProgressText').textContent = '已发送请求，正在等上游写完… 0.0s';
  clearInterval(iqProgressTimer);
  iqProgressTimer = setInterval(() => {
    if (!iqState.busy) return;
    $('iqProgressText').textContent = `已发送请求，正在等上游写完… ${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
  }, 200);
}
function iqProgressStop() {
  clearInterval(iqProgressTimer);
  iqProgressTimer = null;
  $('iqProgress').hidden = true;
}
async function runIqTest() {
  if (iqState.busy || !iqState.id) return;
  iqState.busy = true;
  const abort = new AbortController();
  iqState.abort = abort;
  $('iqSend').disabled = true; $('iqSend').textContent = '生成中…';
  $('iqStatus').textContent = '';
  $('iqError').hidden = true;
  $('iqModel').disabled = true;
  $('iqEffort').disabled = true;
  $('iqModelRefresh').disabled = true;
  iqProgressStart();
  // 静默模式：测试期间弹窗是非模态的，页面照常可用，线路随时能切换。
  // 关掉弹窗只是收起成右下角的小条，请求继续在后台跑。
  iqDockStart();
  const timeout = setTimeout(() => abort.abort(new DOMException('客户端等待超时', 'TimeoutError')), IQ_GENERATE_TIMEOUT_MS);
  try {
    const base = iqState.kind === 'claude'
      ? `/api/claude/routes/${encodeURIComponent(iqState.id)}/generate`
      : `/api/configs/${encodeURIComponent(iqState.id)}/generate`;
    const headers = new Headers({ 'content-type': 'application/json' });
    try { const token = localStorage.getItem(adminTokenKey); if (token) headers.set('x-hot-switch-admin-token', token); } catch {}
    const response = await fetch(base, {
      method: 'POST', headers, signal: abort.signal,
      body: JSON.stringify({
        prompt: IQ_PROMPT,
        ...(iqState.model ? { model: iqState.model } : {}),
        ...(iqState.effort ? { reasoningEffort: iqState.effort } : {}),
      }),
    });
    const text = await response.text();
    let result = null;
    try { result = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok || !result || typeof result !== 'object') {
      const detail = result && typeof result === 'object'
        ? (typeof result.error === 'string' ? result.error : result.error?.message)
        : (text || '').slice(0, 300);
      throw Error(detail || `请求失败 (${response.status})`);
    }
    const html = extractRenderableHtml(result.content);
    $('iqSource').textContent = result.content || '';
    $('iqPreview').srcdoc = html;
    $('iqContext').textContent = iqContextText(iqState.kind, iqState.name, result, iqState.model, iqState.effort);
    $('iqResult').hidden = false;
    selectIqPane('iqResult', 'render');
    const parts = [`模型 ${result.model || iqState.model || '未知'}`];
    if (result.reasoningEffort) parts.push(`智商 ${reasoningValue(result.reasoningEffort)}`);
    else if (iqState.effort) parts.push('智商 默认档');
    parts.push(duration(result.elapsedMs));
    if (result.chunks) parts.push(`${result.chunks} 帧`);
    if (result.ttftMs != null) parts.push(`首字 ${duration(result.ttftMs)}`);
    parts.push(`${String(result.content || '').length} 字符`);
    if (result.complete === false) parts.push('⚠ 未收到终止事件，内容可能不完整');
    $('iqStatus').textContent = parts.join(' · ');
    if (result.warning) {
      $('iqError').textContent = result.warning;
      $('iqError').hidden = false;
    }
    iqDockFinish(true, `${result.model || iqState.model || '完成'} · ${duration(result.elapsedMs)} · ${String(result.content || '').length} 字符`);
  } catch (error) {
    const aborted = abort.signal.aborted;
    $('iqError').textContent = aborted ? '已取消本次生成' : `生成失败：${error.message}`;
    $('iqError').hidden = false;
    iqDockFinish(false, aborted ? '已取消' : `失败：${String(error.message).slice(0, 60)}`);
  } finally {
    clearTimeout(timeout);
    iqProgressStop();
    iqState.busy = false;
    iqState.abort = null;
    $('iqSend').disabled = false; $('iqSend').textContent = '▷ 重新测试';
    $('iqEffort').disabled = false;
    renderIqModels();
  }
}

// ---- 静默运行：右下角小条 + 非模态弹窗 ----------------------------------
// 弹窗开着时进度在弹窗里；一旦最小化/关闭，就收到右下角小条继续跑，
// 结束后小条变成结果摘要，点「展开」把弹窗叫回来。
let iqDockTimer = null;
let iqDockMode = null;   // 'running' | 'ok' | 'fail' | null
let iqDockMeta = '';
function iqDockRender() {
  const dock = $('iqDock');
  // 弹窗开着就没必要再占一块屏；收起后才显示小条。
  if (!iqDockMode || $('iqModal').open) { dock.hidden = true; return; }
  dock.hidden = false;
  dock.className = `iq-dock${iqDockMode === 'ok' ? ' done' : iqDockMode === 'fail' ? ' fail' : ''}`;
  $('iqDockTitle').textContent = `智商测试 · ${iqState.name || '线路'}`;
  $('iqDockMeta').textContent = iqDockMeta;
  $('iqDockCancel').hidden = iqDockMode !== 'running';
}
function iqDockStart() {
  iqDockMode = 'running';
  const startedAt = Date.now();
  clearInterval(iqDockTimer);
  const tick = () => {
    iqDockMeta = iqState.busy
      ? `${iqState.model || '自动模型'} · ${iqState.effort || '默认档'} · ${((Date.now() - startedAt) / 1000).toFixed(1)}s`
      : iqDockMeta;
    iqDockRender();
  };
  tick();
  iqDockTimer = setInterval(tick, 250);
}
function iqDockFinish(ok, meta) {
  clearInterval(iqDockTimer);
  iqDockTimer = null;
  iqDockMode = ok ? 'ok' : 'fail';
  iqDockMeta = meta;
  iqDockRender();
}
function iqDockHide() {
  clearInterval(iqDockTimer);
  iqDockTimer = null;
  iqDockMode = null;
  iqDockMeta = '';
  $('iqDock').hidden = true;
}
function iqMinimize() {
  if ($('iqModal').open) $('iqModal').close();
  if (iqState.busy && iqDockMode !== 'running') iqDockStart();
  iqDockRender();
}
function iqRestore() {
  if (!$('iqModal').open) $('iqModal').show();
  iqDockRender();
}

$('iqSend').addEventListener('click', runIqTest);
$('iqModel').addEventListener('change', event => { iqState.model = event.target.value || ''; });
$('iqEffort').addEventListener('change', event => { iqState.effort = event.target.value || ''; });
$('iqModelRefresh').addEventListener('click', () => { if (!iqState.busy) loadIqModels(); });
$('iqCopy').addEventListener('click', () => iqCopyText($('iqSource').textContent));
$('iqDownload').addEventListener('click', () => iqDownloadHtml(iqState.name, $('iqSource').textContent));
bindIqPanes('iqResult');
$('iqMinimize').addEventListener('click', iqMinimize);
$('iqDockOpen').addEventListener('click', () => { iqRestore(); });
$('iqDockCancel').addEventListener('click', () => {
  iqState.abort?.abort(new DOMException('用户取消', 'AbortError'));
});
$('iqClose').addEventListener('click', () => {
  // 关闭 ≠ 取消：正在跑就收成小条继续跑，避免误点把长任务掐掉。
  if (iqState.busy) { iqMinimize(); return; }
  $('iqModal').close();
  iqDockHide();
});
$('iqModal').addEventListener('close', () => {
  $('iqPreview').srcdoc = '';
  iqDockRender();
});
// ---- 批量智商测试 --------------------------------------------------------
// 勾选多条线路，按并发上限一起跑；每条独立累计自己的结果，
// 跑完点某一行就在下方看它的渲染 / 源码 / 上下文。
const iqBatchState = {
  kind: null, items: [], running: false, concurrency: 3, abort: null,
  selected: new Set(), results: new Map(), detailId: null,
};
function iqBatchCandidates(kind) {
  const list = kind === 'claude' ? claudeState.accounts : state.configs;
  return list.map(item => ({
    id: item.id, name: item.name || '未命名', baseUrl: item.baseUrl || '',
    models: Array.isArray(item.models) ? item.models : [],
  }));
}
function iqBatchRenderList() {
  const box = $('iqBatchList');
  if (!iqBatchState.items.length) {
    box.innerHTML = '<div class="iq-batch-item"><span class="small muted">该页面还没有线路。</span></div>';
    return;
  }
  box.innerHTML = iqBatchState.items.map(item => {
    const result = iqBatchState.results.get(item.id);
    const picked = iqBatchState.selected.has(item.id);
    const state = !result ? '待测'
      : result.status === 'running' ? '测试中…'
        : result.status === 'ok' ? `${duration(result.elapsedMs)} · ${result.contentLength} 字符`
          : '失败';
    const cls = ['iq-batch-item'];
    if (picked) cls.push('picked');
    if (result?.status === 'running') cls.push('running');
    if (result?.status === 'ok') cls.push('ok');
    if (result?.status === 'fail') cls.push('fail');
    const clickable = result && result.status !== 'running' ? ' data-iq-batch-open="' + esc(item.id) + '"' : '';
    return `<div class="${cls.join(' ')}"${clickable}><label><input type="checkbox" data-iq-batch-pick="${esc(item.id)}" ${picked ? 'checked' : ''} ${iqBatchState.running ? 'disabled' : ''}><span class="iq-batch-name" title="${esc(item.name)}">${esc(item.name)}</span></label><span class="iq-batch-url mono" title="${esc(item.baseUrl)}">${esc(item.baseUrl)}</span><span class="iq-batch-state">${esc(state)}</span></div>`;
  }).join('');
  $('iqBatchCount').textContent = `已选 ${iqBatchState.selected.size} 条`;
  $('iqBatchSend').disabled = iqBatchState.running || !iqBatchState.selected.size;
  $('iqBatchSend').textContent = iqBatchState.running ? '测试中…' : '▷ 开始批量测试';
  $('iqBatchCancel').hidden = !iqBatchState.running;
  $('iqBatchAll').disabled = iqBatchState.running;
  $('iqBatchInvert').disabled = iqBatchState.running;
  $('iqBatchNone').disabled = iqBatchState.running;
}
function iqBatchShowDetail(id) {
  const result = iqBatchState.results.get(id);
  const item = iqBatchState.items.find(entry => entry.id === id);
  if (!result || result.status === 'running' || !item) return;
  iqBatchState.detailId = id;
  $('iqBatchDetail').hidden = false;
  $('iqBatchDetailTitle').textContent = `${item.name} · ${result.model || '未知模型'}`;
  if (result.status === 'ok') {
    $('iqBatchSource').textContent = result.content;
    $('iqBatchPreview').srcdoc = extractRenderableHtml(result.content);
    $('iqBatchContext').textContent = iqContextText(iqBatchState.kind, item.name, result.payload, result.requestedModel, result.requestedEffort);
    selectIqPane('iqBatchDetail', 'render');
  } else {
    $('iqBatchSource').textContent = result.error || '（无内容）';
    $('iqBatchPreview').srcdoc = '';
    $('iqBatchContext').textContent = `=== 失败 ===\n线路   ${item.name}\n错误   ${result.error || '未知错误'}\n耗时   ${duration(result.elapsedMs)}`;
    selectIqPane('iqBatchDetail', 'context');
  }
  $('iqBatchDetail').scrollIntoView({ block: 'nearest' });
}
// 单条测试：与单测走同一后端端点，只是不经过弹窗 UI。
async function iqBatchRunOne(item, model, effort, signal) {
  const base = iqBatchState.kind === 'claude'
    ? `/api/claude/routes/${encodeURIComponent(item.id)}/generate`
    : `/api/configs/${encodeURIComponent(item.id)}/generate`;
  const headers = new Headers({ 'content-type': 'application/json' });
  try { const token = localStorage.getItem(adminTokenKey); if (token) headers.set('x-hot-switch-admin-token', token); } catch {}
  const startedAt = Date.now();
  const response = await fetch(base, {
    method: 'POST', headers, signal,
    body: JSON.stringify({
      prompt: IQ_PROMPT,
      ...(model ? { model } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
    }),
  });
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok || !payload || typeof payload !== 'object' || payload.error) {
    const detail = payload && typeof payload === 'object'
      ? (typeof payload.error === 'string' ? payload.error : payload.error?.message)
      : (text || '').slice(0, 300);
    return { status: 'fail', error: detail || `请求失败 (${response.status})`, elapsedMs: Date.now() - startedAt };
  }
  return {
    status: 'ok', elapsedMs: payload.elapsedMs ?? (Date.now() - startedAt),
    model: payload.model || model || '', content: String(payload.content || ''),
    contentLength: String(payload.content || '').length, payload,
    requestedModel: model, requestedEffort: effort,
  };
}
async function iqBatchRunSelected() {
  if (iqBatchState.running || !iqBatchState.selected.size) return;
  const model = $('iqBatchModel').value.trim();
  const effort = $('iqBatchEffort').value;
  iqBatchState.concurrency = Math.max(1, Number($('iqBatchConcurrency').value) || 3);
  iqBatchState.running = true;
  iqBatchState.results.clear();
  iqBatchState.detailId = null;
  $('iqBatchDetail').hidden = true;
  $('iqBatchError').hidden = true;
  $('iqBatchStatus').textContent = '';
  const abort = new AbortController();
  iqBatchState.abort = abort;
  const targets = iqBatchState.items.filter(item => iqBatchState.selected.has(item.id));
  for (const item of targets) iqBatchState.results.set(item.id, { status: 'running' });
  iqBatchRenderList();
  let done = 0;
  const total = targets.length;
  const tick = () => { $('iqBatchStatus').textContent = `已完成 ${done}/${total} 条`; };
  tick();
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      if (abort.signal.aborted) return;
      const item = targets[cursor++];
      try {
        const result = await iqBatchRunOne(item, model, effort, abort.signal);
        iqBatchState.results.set(item.id, result);
      } catch (error) {
        iqBatchState.results.set(item.id, {
          status: 'fail',
          error: abort.signal.aborted ? '已停止' : String(error?.message || '请求失败'),
          elapsedMs: 0,
        });
      }
      done += 1;
      tick();
      iqBatchRenderList();
    }
  };
  await Promise.all(Array.from({ length: Math.min(iqBatchState.concurrency, targets.length) }, worker));
  iqBatchState.running = false;
  iqBatchState.abort = null;
  iqBatchRenderList();
  const okCount = [...iqBatchState.results.values()].filter(item => item.status === 'ok').length;
  $('iqBatchStatus').textContent = abort.signal.aborted
    ? `已停止：完成 ${done}/${total} 条`
    : `完成 ${okCount}/${total} 条成功`;
}
function openIqBatch(kind) {
  iqBatchState.kind = kind;
  iqBatchState.items = iqBatchCandidates(kind);
  iqBatchState.selected = new Set(iqBatchState.items.map(item => item.id));
  iqBatchState.results.clear();
  iqBatchState.detailId = null;
  iqBatchState.running = false;
  $('iqBatchTitle').textContent = `批量智商测试 · ${kind === 'claude' ? 'Claude 线路' : 'Codex 线路'}`;
  $('iqBatchMeta').textContent = `共 ${iqBatchState.items.length} 条线路，默认全选。勾选后一次并发跑完，点结果行可看渲染、源码和上下文。`;
  $('iqBatchStatus').textContent = '';
  $('iqBatchError').hidden = true;
  $('iqBatchDetail').hidden = true;
  $('iqBatchModel').value = '';
  $('iqBatchEffort').value = '';
  $('iqBatchList').innerHTML = '';
  iqBatchRenderList();
  selectIqPane('iqBatchDetail', 'render');
  // 同样非模态：批量跑着的时候还能切线路、看别的页面。
  if (!$('iqBatchModal').open) $('iqBatchModal').show();
}
$('codexBatchIq').addEventListener('click', () => openIqBatch('codex'));
$('claudeBatchIq').addEventListener('click', () => openIqBatch('claude'));
$('iqBatchAll').addEventListener('click', () => {
  iqBatchState.selected = new Set(iqBatchState.items.map(item => item.id));
  iqBatchRenderList();
});
$('iqBatchNone').addEventListener('click', () => { iqBatchState.selected.clear(); iqBatchRenderList(); });
$('iqBatchInvert').addEventListener('click', () => {
  iqBatchState.selected = new Set(iqBatchState.items.filter(item => !iqBatchState.selected.has(item.id)).map(item => item.id));
  iqBatchRenderList();
});
$('iqBatchList').addEventListener('change', event => {
  const id = event.target?.dataset?.iqBatchPick;
  if (!id) return;
  if (event.target.checked) iqBatchState.selected.add(id); else iqBatchState.selected.delete(id);
  iqBatchRenderList();
});
$('iqBatchList').addEventListener('click', event => {
  const row = event.target.closest('[data-iq-batch-open]');
  if (!row) return;
  if (event.target.closest('input,label')) return;
  iqBatchShowDetail(row.dataset.iqBatchOpen);
});
$('iqBatchSend').addEventListener('click', iqBatchRunSelected);
$('iqBatchCancel').addEventListener('click', () => { iqBatchState.abort?.abort(new DOMException('用户停止', 'AbortError')); });
$('iqBatchCopy').addEventListener('click', () => iqCopyText($('iqBatchSource').textContent));
$('iqBatchDownload').addEventListener('click', () => {
  const item = iqBatchState.items.find(entry => entry.id === iqBatchState.detailId);
  iqDownloadHtml(item?.name || 'iq-batch', $('iqBatchSource').textContent);
});
$('iqBatchClose').addEventListener('click', () => $('iqBatchModal').close());
$('iqBatchModal').addEventListener('close', () => {
  iqBatchState.abort?.abort(new DOMException('弹窗已关闭', 'AbortError'));
  iqBatchState.abort = null;
  $('iqBatchPreview').srcdoc = '';
});
bindIqPanes('iqBatchDetail');
$('claudeCockpitPreview').addEventListener('click', () => claudeRun(async () => {
  const data = await call('/api/claude/cockpit');
  const box = $('claudeCockpit');
  box.hidden = false;
  box.innerHTML = `<div class="section-label"><span>Cockpit 中的 Claude 账号 (${data.accounts.length})</span><span class="small muted mono">${esc(data.dir)}</span></div>` + (data.accounts.length
    ? `<ul class="claude-cockpit-list">${data.accounts.map(a => `<li><strong>${esc(a.name)}</strong><span class="mono muted">${esc(a.baseUrl || '—')}</span><span class="mono muted">${esc(a.keyPreview)}</span><span class="${a.error ? 'danger-text' : a.imported ? 'ok-text' : 'muted'}">${a.error ? esc(a.error) : a.imported ? '已导入' : '未导入'}</span></li>`).join('')}</ul>`
    : '<p class="muted small">未找到 Claude 账号。</p>');
}));
