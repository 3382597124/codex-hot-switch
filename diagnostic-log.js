'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const TOP_FIELDS = [
  'schemaVersion', 'event', 'at', 'startedAt', 'requestId', 'processPid', 'processStartedAt',
  'parentPid', 'nodeVersion', 'routeId', 'method', 'path', 'attempts', 'status',
  'outcome', 'transportOutcome', 'upstreamOutcome', 'deliveryOutcome', 'severity', 'timeoutKind', 'firstDisconnect', 'error',
  'lastSseEvent', 'terminalEvent', 'observationTruncated', 'upstreamBytes',
  'upstreamChunks', 'lastUpstreamByteAt', 'lastUpstreamByteMs', 'upstreamRequestId',
  'upstreamEndAt', 'upstreamEndMs', 'attemptHistory', 'totalMs', 'streamMode', 'activeProxyRequests',
  'exitCode', 'signal', 'reason', 'responseStarted', 'responseCompleted',
  'downstreamBytes', 'downstreamChunks', 'downstreamEndAt', 'downstreamFinishedAt', 'downstreamFinishedMs', 'headersAt',
  'firstByteAt', 'firstByteMs', 'ttfbMs', 'durationMs', 'attempt', 'role',
];
const NESTED_FIELDS = [
  'at', 'ms', 'elapsedMs', 'source', 'side', 'kind', 'phase', 'event', 'name', 'type',
  'code', 'message', 'cause', 'causeCode', 'errno', 'syscall', 'reason',
  'status', 'statusCode', 'attempt', 'routeId', 'role', 'startedAt', 'endedAt',
  'startAt', 'endAt', 'durationMs', 'totalMs', 'ttfbMs', 'firstByteMs',
  'outcome', 'transportOutcome', 'upstreamOutcome', 'deliveryOutcome', 'severity', 'timeoutKind', 'firstDisconnect', 'error',
  'lastSseEvent', 'terminalEvent', 'observationTruncated', 'upstreamBytes',
  'upstreamChunks', 'lastUpstreamByteAt', 'lastUpstreamByteMs', 'upstreamRequestId',
  'upstreamEndAt', 'upstreamEndMs', 'downstreamFinishedAt', 'downstreamFinishedMs', 'responseStarted', 'responseCompleted', 'retry', 'retryable',
];

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
function ownData(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

// Only bounded, allowlisted data properties are copied. Never call getters or
// toJSON hooks, or retain payloads, headers, credentials, stacks or full config.
function sanitizeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  let budget = 256;
  let truncated = false;
  function safe(value, key, depth) {
    // Allow three cause links even inside attemptHistory.firstDisconnect.error;
    // its deepest primitive is at depth 7. Node/byte budgets still apply.
    if (--budget < 0 || depth > 7) { truncated = true; return undefined; }
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value === 'string') {
      const limit = key === 'message' || key === 'error' ? 512 : 256;
      let text = value;
      if (key === 'path') {
        if (/^https?:\/\//i.test(text)) {
          try { text = new URL(text).pathname; } catch { text = '[invalid-path]'; }
        } else { text = text.split(/[?#]/, 1)[0]; }
      }
      if (text.length > limit) { text = text.slice(0, limit); truncated = true; }
      return text.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
        .replace(/\b(?:sk|ak|rk|pk|key)-[A-Za-z0-9_-]{6,}/gi, '[redacted]')
        .replace(/\bnap_[A-Za-z0-9_-]{8,}/gi, '[redacted]')
        .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[redacted]');
    }
    if (!value || typeof value !== 'object') return undefined;
    if (Array.isArray(value)) {
      if (key !== 'attemptHistory') return undefined;
      const length = Math.min(value.length, 5);
      if (value.length > length) truncated = true;
      const result = [];
      for (let i = 0; i < length; i += 1) {
        const item = safe(ownData(value, String(i)), 'attempt', depth + 1);
        if (item !== undefined) result.push(item);
      }
      return result;
    }
    const result = {};
    for (const childKey of NESTED_FIELDS) {
      const valueForKey = ownData(value, childKey);
      if (valueForKey === undefined) continue;
      const clean = safe(valueForKey, childKey, depth + 1);
      if (clean !== undefined) result[childKey] = clean;
    }
    return result;
  }
  const result = {};
  for (const key of TOP_FIELDS) {
    const value = ownData(record, key);
    if (value === undefined) continue;
    const clean = safe(value, key, 0);
    if (clean !== undefined) result[key] = clean;
  }
  if (truncated) result.observationTruncated = true;
  return Object.keys(result).length ? result : null;
}

function createDiagnosticLog(options = {}) {
  options = options && typeof options === 'object' ? options : {};
  const filePath = typeof options.filePath === 'string' && options.filePath ? options.filePath : null;
  const maxBytes = positiveInteger(options.maxBytes, 2 * 1024 * 1024);
  const maxQueue = positiveInteger(options.maxQueue, 256);
  const maxRecordBytes = Math.min(maxBytes, positiveInteger(options.maxRecordBytes, 32768));
  const queue = [];
  const waiters = [];
  const counters = {
    accepted: 0, written: 0, dropped: 0, droppedQueue: 0, droppedOversize: 0,
    droppedInvalid: 0, droppedWriteError: 0, writeErrors: 0, rotations: 0,
    resetOversizedFiles: 0, bytesWritten: 0, lastErrorCode: null, lastErrorAt: null,
  };
  let scheduled = false;
  let running = false;
  let inFlight = false;
  let initialized = false;
  let currentBytes = 0;

  function drop(reason) { counters.dropped += 1; counters[reason] += 1; return false; }
  function noteError(error) {
    counters.writeErrors += 1;
    counters.lastErrorCode = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)
      ? error.code : 'WRITE_ERROR';
    counters.lastErrorAt = new Date().toISOString();
  }
  async function fileSize(name) {
    try { return (await fs.stat(name)).size; }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  }
  async function initialize() {
    if (initialized) return;
    if (!filePath) throw Object.assign(new Error('Invalid diagnostic file path'), { code: 'INVALID_FILE_PATH' });
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    // A prior limit may have been larger. Reset only these two dedicated log
    // files instead of retaining history that violates the configured bound.
    for (const name of [filePath, filePath + '.1']) {
      if (await fileSize(name) > maxBytes) {
        await fs.truncate(name, 0);
        counters.resetOversizedFiles += 1;
      }
    }
    currentBytes = await fileSize(filePath);
    initialized = true;
  }
  async function persist(entry) {
    await initialize();
    if (currentBytes + entry.bytes > maxBytes) {
      await fs.rm(filePath + '.1', { force: true });
      try {
        await fs.rename(filePath, filePath + '.1');
        counters.rotations += 1;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      currentBytes = 0;
    }
    try {
      await fs.appendFile(filePath, entry.line, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      // Roll back a possible partial disk-full write. Neither error reaches
      // business code; re-stat on the next attempt if recovery was incomplete.
      try { await fs.truncate(filePath, currentBytes); } catch {}
      initialized = false;
      throw error;
    }
    currentBytes += entry.bytes;
    counters.written += 1;
    counters.bytesWritten += entry.bytes;
  }
  async function drain() {
    scheduled = false;
    running = true;
    try {
      while (queue.length) {
        const entry = queue.shift();
        inFlight = true;
        try { await persist(entry); }
        catch (error) { noteError(error); drop('droppedWriteError'); }
        finally { inFlight = false; }
      }
    } finally {
      running = false;
      for (const resolve of waiters.splice(0)) resolve();
    }
  }
  function write(record) {
    try {
      if (queue.length + Number(inFlight) >= maxQueue) return drop('droppedQueue');
      const clean = sanitizeRecord(record);
      if (!clean) return drop('droppedInvalid');
      const line = JSON.stringify(clean) + '\n';
      const bytes = Buffer.byteLength(line, 'utf8');
      if (bytes > maxRecordBytes) return drop('droppedOversize');
      queue.push({ line, bytes });
      counters.accepted += 1;
      if (!running && !scheduled) { scheduled = true; setImmediate(drain); }
      return true;
    } catch { return drop('droppedInvalid'); }
  }
  function flush() {
    return running || scheduled || queue.length ? new Promise(resolve => waiters.push(resolve)) : Promise.resolve();
  }
  function status() {
    return { ...counters, queued: queue.length, inFlight: Number(inFlight),
      pending: queue.length + Number(inFlight), draining: running || scheduled,
      currentBytes, maxBytes, maxQueue, maxRecordBytes };
  }
  return { write, flush, status };
}

module.exports = { createDiagnosticLog };
