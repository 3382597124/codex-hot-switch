'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const ACL_COMMAND_TIMEOUT_MS = 10000;

// A protector owns one cached SID lookup. A failed lookup can be retried; a
// successful lookup is shared by subsequent writes and concurrent callers.
function createWindowsConfigProtector({ run = execFileAsync, systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows' } = {}) {
  let sidPromise = null;
  const commandOptions = { encoding: 'utf8', windowsHide: true, timeout: ACL_COMMAND_TIMEOUT_MS, maxBuffer: 65536 };
  const executable = name => path.join(systemRoot, 'System32', name);
  const sidFrom = value => String(value || '').match(/\bS-\d-\d+(?:-\d+)+\b/i)?.[0];

  async function findSid() {
    try {
      const result = await run(executable('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], commandOptions);
      const sid = sidFrom(result.stdout);
      if (sid) return sid;
    } catch {
      // PowerShell also works for service environments without usable whoami.
    }
    const result = await run(executable(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe')), [
      '-NoProfile', '-NonInteractive', '-Command',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    ], commandOptions);
    const sid = sidFrom(result.stdout);
    if (!sid) throw new Error('Could not determine the current user SID for configuration protection');
    return sid;
  }

  function currentSid() {
    if (!sidPromise) sidPromise = findSid().catch(error => { sidPromise = null; throw error; });
    return sidPromise;
  }

  return async function protect(filePath) {
    const sid = await currentSid();
    await run(executable('icacls.exe'), [
      filePath, '/inheritance:r', '/grant:r', `*${sid}:F`, '*S-1-5-18:F', '*S-1-5-32-544:F',
    ], commandOptions);
  };
}

let windowsProtector;
async function protectConfigFile(filePath) {
  if (process.platform !== 'win32') return fs.chmod(filePath, 0o600);
  windowsProtector ||= createWindowsConfigProtector();
  return windowsProtector(filePath);
}

// Serialize read/modify/write transactions in the caller. This function only
// commits one complete snapshot; it never mutates the caller's in-memory store.
function createAtomicConfigWriter({ filePath, protect = protectConfigFile }) {
  if (typeof filePath !== 'string' || !filePath) throw new TypeError('A configuration filePath is required');
  if (typeof protect !== 'function') throw new TypeError('protect must be a function');
  const target = path.resolve(filePath);

  return async function write(value) {
    // Capture before yielding so later caller mutations cannot alter this write.
    const content = JSON.stringify(value, null, 2);
    if (content === undefined) throw new TypeError('Configuration must be JSON serializable');
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    let created = false;
    let committed = false;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      created = true;
      // Windows ignores the POSIX mode argument. Protect the empty file before
      // writing credentials, then retain that ACL when renaming in this folder.
      await protect(temporary);
      await handle.writeFile(content, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(temporary, target);
      committed = true;
    } finally {
      if (handle) await handle.close().catch(() => {});
      // Delete only a temporary file created by this write, and do not mask the
      // original failure with a secondary cleanup error.
      if (created && !committed) await fs.unlink(temporary).catch(() => {});
    }
  };
}

module.exports = { createAtomicConfigWriter, createWindowsConfigProtector };
