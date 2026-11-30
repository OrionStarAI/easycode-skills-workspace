#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE_URL = 'https://skills.deepvlab.ai';
const USAGE = 'Usage: node scripts/market.mjs status | login | search <keyword> | install <id-or-name> [--dir <directory>]';
const MAX_JSON = 8 * 1024 * 1024;
const MAX_ZIP = 50 * 1024 * 1024;
const allowLoopback = process.env.MARKET_ALLOW_INSECURE_LOOPBACK === '1';

function checkedUrl(value, label = 'URL') {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must be a valid HTTPS URL`); }
  if (url.username || url.password) throw new Error(`${label} must not contain credentials`);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback && allowLoopback)) {
    throw new Error(`${label} must use HTTPS (HTTP is allowed only for loopback with MARKET_ALLOW_INSECURE_LOOPBACK=1)`);
  }
  return url;
}

function trustedOrigin(url) {
  if (url.origin === DEFAULT_BASE_URL) return true;
  return allowLoopback && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

// Never refresh or modify EasyCode's credential; a missing or expired one is anonymous.
async function credential() {
  const dir = join(homedir(), '.easycode-user');
  const path = join(dir, 'jwt-token.json');
  let directory;
  try { directory = await lstat(dir); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Cannot safely access EasyCode credentials');
  }
  const posix = process.platform !== 'win32';
  if (!directory.isDirectory() || directory.isSymbolicLink() ||
      (posix && ((directory.mode & 0o022) || directory.uid !== process.getuid()))) {
    throw new Error('Unsafe EasyCode credential directory permissions or symlink');
  }
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 65536 ||
        (posix && ((stat.mode & 0o077) || stat.uid !== process.getuid()))) {
      throw new Error('Unsafe EasyCode credential file permissions or type');
    }
    // Also reject symlinks on platforms without O_NOFOLLOW and detect directory replacement.
    const [entry, after] = await Promise.all([lstat(path), lstat(dir)]);
    if (entry.isSymbolicLink() || entry.ino !== stat.ino || entry.dev !== stat.dev ||
        after.isSymbolicLink() || after.ino !== directory.ino || after.dev !== directory.dev) {
      throw new Error('Unsafe EasyCode credential path');
    }
    let value;
    try { value = JSON.parse(await file.readFile('utf8')); } catch { return null; }
    if (typeof value?.accessToken !== 'string' || !value.accessToken ||
        !/^[A-Za-z0-9._~+/-]+=*$/.test(value.accessToken) ||
        typeof value.expiresAt !== 'number' || !Number.isFinite(value.expiresAt) || value.expiresAt <= Date.now()) return null;
    return value.accessToken;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.message.startsWith('Unsafe EasyCode')) throw error;
    throw new Error('Cannot safely access EasyCode credentials');
  } finally { await file?.close(); }
}

async function request(url, { limit, redirects = 0, accept, token, timeout = 15000 }) {
  const signal = AbortSignal.timeout(timeout);
  for (let count = 0; ; count++) {
    let response;
    const headers = { accept };
    if (token && trustedOrigin(url)) headers.authorization = `Bearer ${token}`;
    try { response = await fetch(url, { headers, redirect: 'manual', signal }); }
    catch { throw new Error('Market request failed or timed out'); }
    if ([301, 302, 303, 307, 308].includes(response.status) && count < redirects) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('Market redirect has no location');
      let next;
      try { next = new URL(location, url); } catch { throw new Error('Invalid market redirect'); }
      url = checkedUrl(next, 'Redirect URL');
      // Redirects may point to signed storage, including on the same origin.
      token = undefined;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Market request failed: HTTP ${response.status}`);
    }
    const length = response.headers.get('content-length');
    if (length && /^\d+$/.test(length) && Number(length) > limit) {
      await response.body?.cancel();
      throw new Error('Market response exceeds size limit');
    }
    const chunks = []; let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw new Error('Market response exceeds size limit');
        chunks.push(chunk);
      }
    } catch (error) {
      if (error.message.includes('size limit')) throw error;
      throw new Error('Market response failed or timed out');
    }
    return Buffer.concat(chunks, size);
  }
}

async function jsonRequest(url, token) {
  const data = await request(url, { limit: MAX_JSON, accept: 'application/json', token });
  try { return JSON.parse(data.toString('utf8')); } catch { throw new Error('Market returned invalid JSON'); }
}

async function extract(archive, directory, name) {
  const helper = fileURLToPath(new URL('./market-extract.py', import.meta.url));
  await new Promise((resolvePromise, reject) => {
    const child = spawn('python3', ['-I', helper, archive, directory, name], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    child.on('error', () => reject(new Error('Unable to start Python 3 for secure extraction')));
    child.on('close', (code) => code === 0 ? resolvePromise(stdout.trim()) : reject(new Error(stderr.trim() || 'Archive extraction failed')));
  }).then((name) => process.stdout.write(`Installed ${name} in ${directory}\n`));
}

async function main() {
  const args = process.argv.slice(2);
  if (!['status', 'login', 'search', 'install'].includes(args[0]) ||
      (['status', 'login'].includes(args[0]) && args.length !== 1) ||
      (['search', 'install'].includes(args[0]) && !args[1]?.trim()) ||
      (args[0] === 'search' && args.length !== 2) ||
      (args[0] === 'install' && !(args.length === 2 || (args.length === 4 && args[2] === '--dir' && args[3].trim())))) throw new Error(USAGE);
  if (args[0] === 'login') {
    process.stdout.write('Open EasyCode desktop or start the EasyCode CLI in interactive mode and sign in using its existing login interface. Then run market status. This command does not initiate a standalone browser login or change credentials.\n');
    return;
  }
  const base = checkedUrl(process.env.MARKET_BASE_URL ?? DEFAULT_BASE_URL, 'MARKET_BASE_URL');
  if (args[0] === 'status' && !trustedOrigin(base)) throw new Error('Status verification requires the trusted marketplace origin');
  const token = trustedOrigin(base) ? await credential() : null;
  if (args[0] === 'status') {
    if (!token) throw new Error('Not logged in or EasyCode credentials expired. Run market login for instructions.');
    let status;
    try { status = await jsonRequest(new URL('/api/agent-market/status', base), token); }
    catch (error) {
      if (error.message === 'Market request failed: HTTP 401') throw new Error('Market rejected the EasyCode session (HTTP 401). Run market login for instructions.');
      throw error;
    }
    if (status?.authenticated !== true) throw new Error('Market returned invalid authentication status');
    process.stdout.write('Authenticated with EasyCode.\n');
    return;
  }
  const endpoint = new URL('/api/agent-market/skills', base);
  if (args[0] === 'search') {
    endpoint.searchParams.set('q', args[1]);
    const text = JSON.stringify(await jsonRequest(endpoint, token), null, 2);
    process.stdout.write(`${token ? text.split(token).join('[REDACTED]') : text}\n`);
    return;
  }
  const result = await jsonRequest(endpoint, token);
  if (!Array.isArray(result?.skills)) throw new Error('Market returned invalid skill listing');
  const matches = result.skills.filter((skill) => skill && (String(skill.id) === args[1] || skill.name === args[1]));
  if (matches.length !== 1) throw new Error(matches.length ? 'Skill selection is ambiguous' : 'Skill not found');
  const skill = matches[0];
  if (!Number.isSafeInteger(skill.id) || skill.id < 1) throw new Error('Skill has invalid id');
  if (typeof skill.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(skill.name) || (token && skill.name.includes(token))) throw new Error('Skill has invalid name');
  if (typeof skill.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(skill.sha256)) throw new Error('Skill has no valid SHA256 checksum');
  const download = new URL(`/api/agent-market/skills/${skill.id}/download`, base);
  const data = await request(download, { limit: MAX_ZIP, redirects: 5, accept: 'application/zip', token, timeout: 300000 });
  if (createHash('sha256').update(data).digest('hex') !== skill.sha256.toLowerCase()) throw new Error('SHA256 checksum mismatch');
  const directory = resolve(args[3] ?? join(homedir(), '.easycode-user', 'skills'));
  const temp = await mkdtemp(join(tmpdir(), 'market-'));
  try {
    const archive = join(temp, 'archive.zip');
    await writeFile(archive, data, { mode: 0o600, flag: 'wx' });
    await mkdir(directory, { recursive: true });
    await extract(archive, directory, skill.name);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
