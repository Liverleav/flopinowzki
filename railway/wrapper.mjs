#!/usr/bin/env node
// Railway wrapper for flop_farmOS — persistent scheduler, dry-run by default.
// Safety defaults: nothing runs (no claim/session/reclaim, no WSS) unless
// FLOP_BOT_ENABLED=true AND a keystore + passphrase are configured by the owner
// inside Railway. Secrets are never taken from argv and never logged.
import { spawn } from 'node:child_process';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = resolve(process.env.FLOP_DATA_DIR || '/data');
const STATE_DIR = join(DATA_DIR, 'state');
const LOG_DIR = join(DATA_DIR, 'logs');
const WALLET_DIR = join(DATA_DIR, 'wallets');
const CONFIG_PATH = join(DATA_DIR, 'config.json');
const KEYSTORE_PATH = join(WALLET_DIR, 'wallet.json');
const LOCK_PATH = join(STATE_DIR, 'wrapper.lock');
const LOG_PATH = join(LOG_DIR, 'wrapper.log');
const MAX_LOG_BYTES = 1024 * 1024; // 1 MiB, one rotated copy kept
const INTERVAL_MS = Math.max(300, Number(process.env.FLOP_INTERVAL_SECONDS || 600) || 600) * 1000;
const STEP_TIMEOUT_MS = Math.max(300, Number(process.env.FLOP_STEP_TIMEOUT_SECONDS || 1800) || 1800) * 1000;
const ENABLED = /^(1|true|yes)$/i.test(process.env.FLOP_BOT_ENABLED || '');
const PRESET = ['tiny', 'conservative'].includes(process.env.FLOP_PRESET) ? process.env.FLOP_PRESET : 'tiny';
const RPC_URL = process.env.FLOP_RPC_URL || 'wss://testnet.flop.network';

let child = null;
let running = false;
let shuttingDown = false;
let timer = null;
let ws = null;
let wsBackoffMs = 5000;
let lastHeadLogAt = 0;
let passfilePath = null;

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  try {
    if (existsSync(LOG_PATH) && statSync(LOG_PATH).size > MAX_LOG_BYTES) {
      renameSync(LOG_PATH, LOG_PATH + '.1');
    }
    appendFileSync(LOG_PATH, line + '\n', { mode: 0o600 });
  } catch { /* stdout logging still works if the volume is unavailable */ }
}

function ensureDirs() {
  for (const d of [DATA_DIR, STATE_DIR, LOG_DIR, WALLET_DIR]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    try { chmodSync(d, 0o700); } catch { /* volume may not support chmod */ }
  }
}

function loadPreset() {
  const raw = JSON.parse(readFileSync(join(APP_DIR, 'presets', `${PRESET}.json`), 'utf8'));
  return raw;
}

// common.mjs forces a passfile on disk. Prefer tmpfs (/dev/shm, RAM-only,
// wiped on restart) so the passphrase never lands on the persistent volume.
function materializePassfile() {
  const pass = process.env.FLOP_KEYSTORE_PASSWORD || '';
  if (pass) {
    for (const candidate of ['/dev/shm/flop-passfile', join(DATA_DIR, '.passfile')]) {
      try {
        writeFileSync(candidate, pass + '\n', { mode: 0o600 });
        chmodSync(candidate, 0o600);
        passfilePath = candidate;
        if (candidate.startsWith(DATA_DIR)) {
          log('warning: /dev/shm unavailable, passfile is on the volume (0600); prefer tmpfs');
        }
        return true;
      } catch { /* try next candidate */ }
    }
    log('error: could not write passfile');
    return false;
  }
  // Owner may instead have uploaded a passfile to the volume themselves.
  const uploaded = join(WALLET_DIR, 'password.txt');
  if (existsSync(uploaded)) { passfilePath = uploaded; return true; }
  return false;
}

function ensureConfig() {
  if (existsSync(CONFIG_PATH)) return true;
  try {
    const preset = loadPreset();
    const cfg = { ...preset.config, rpc: RPC_URL };
    cfg.wallets = [{
      name: 'wallet',
      keystore: KEYSTORE_PATH,
      passfile: passfilePath || '/dev/shm/flop-passfile',
      proxy: '',
    }];
    writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    log(`config generated from preset "${PRESET}" at ${CONFIG_PATH}`);
    return true;
  } catch (e) {
    log(`error: could not generate config: ${e.message}`);
    return false;
  }
}

// If the passfile location changed (tmpfs vs volume), keep config in sync.
function syncConfigPassfile() {
  if (!passfilePath || !existsSync(CONFIG_PATH)) return;
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    if (cfg.wallets?.[0] && cfg.wallets[0].passfile !== passfilePath) {
      cfg.wallets[0].passfile = passfilePath;
      cfg.wallets[0].keystore = KEYSTORE_PATH;
      writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    }
  } catch { /* leave config untouched on parse errors */ }
}

// One-time wallet creation inside the real service container (which has the
// /data volume), for owners without shell access. Only runs when the owner
// explicitly sets FLOP_CREATE_WALLET=true. Mnemonic is generated in memory
// and never logged; only the public address is logged. Never overwrites.
async function maybeCreateWallet() {
  if (!/^(1|true|yes)$/i.test(process.env.FLOP_CREATE_WALLET || '')) return;
  if (existsSync(KEYSTORE_PATH)) {
    try {
      const { address } = JSON.parse(readFileSync(KEYSTORE_PATH, 'utf8'));
      log(`wallet already exists, not overwriting. Address: ${address}`);
    } catch { log('wallet file already exists, not overwriting'); }
    log('set FLOP_CREATE_WALLET=false now');
    return;
  }
  const pass = process.env.FLOP_KEYSTORE_PASSWORD || '';
  if (pass.length < 12) {
    log('FLOP_CREATE_WALLET=true but FLOP_KEYSTORE_PASSWORD missing/short (min 12); wallet NOT created');
    return;
  }
  const { Keyring } = await import('@polkadot/keyring');
  const { cryptoWaitReady, mnemonicGenerate } = await import('@polkadot/util-crypto');
  await cryptoWaitReady();
  const keyring = new Keyring({ type: 'ed25519', ss58Format: 42 });
  const pair = keyring.addFromUri(mnemonicGenerate(12), { name: 'flopinowzki-testnet' }, 'ed25519');
  writeFileSync(KEYSTORE_PATH, JSON.stringify(pair.toJson(pass)), { mode: 0o600 });
  try { chmodSync(KEYSTORE_PATH, 0o600); } catch { /* ignore */ }
  log(`Wallet testnet created. Address: ${pair.address}`);
  log('set FLOP_CREATE_WALLET=false now');
}

function readiness() {
  const problems = [];
  if (!ENABLED) problems.push('FLOP_BOT_ENABLED is not true (dry-run)');
  if (!existsSync(KEYSTORE_PATH)) {
    problems.push(`keystore missing at ${KEYSTORE_PATH} (upload it via railway ssh, never via GitHub/chat)`);
  } else {
    try { JSON.parse(readFileSync(KEYSTORE_PATH, 'utf8')); }
    catch { problems.push('keystore file is not valid JSON'); }
  }
  if (!passfilePath) {
    problems.push('no passphrase: set sealed variable FLOP_KEYSTORE_PASSWORD in Railway');
  }
  if (!existsSync(CONFIG_PATH)) problems.push('config could not be generated');
  return problems;
}

function acquireLock() {
  if (existsSync(LOCK_PATH)) {
    const pid = Number(readFileSync(LOCK_PATH, 'utf8').trim());
    if (pid && pid !== process.pid) {
      try { process.kill(pid, 0); return false; } catch { /* stale lock */ }
    }
  }
  writeFileSync(LOCK_PATH, String(process.pid), { mode: 0o600 });
  return true;
}

function runChild(label, cmd, args, timeoutMs) {
  return new Promise((resolvePromise) => {
    log(`${label}: starting`);
    const presetEnv = (() => {
      try { return loadPreset().env || {}; } catch { return {}; }
    })();
    child = spawn(cmd, args, {
      cwd: APP_DIR,
      detached: true, // own process group so SIGTERM reaches grandchildren
      env: {
        ...process.env,
        ...presetEnv,
        FLOP_DIR: APP_DIR,
        FLOP_STATE: STATE_DIR,
        FLOP_CONFIG: CONFIG_PATH,
        FLOP_KEYSTORE: KEYSTORE_PATH,
        FLOP_PASSFILE: passfilePath || '',
        NODE_OPTIONS: '--max-old-space-size=192',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const killTimer = setTimeout(() => {
      log(`${label}: timeout after ${Math.round(timeoutMs / 1000)}s, terminating process group`);
      killChild('SIGTERM');
      setTimeout(() => killChild('SIGKILL'), 20000).unref();
    }, timeoutMs);
    const onData = (buf) => {
      for (const line of buf.toString().split('\n')) {
        if (line.trim()) log(`${label}: ${line.slice(0, 300)}`);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => {
      clearTimeout(killTimer); child = null;
      log(`${label}: spawn error: ${e.message}`);
      resolvePromise(1);
    });
    child.on('close', (code, signal) => {
      clearTimeout(killTimer); child = null;
      log(`${label}: exited code=${code ?? 'null'} signal=${signal ?? 'none'}`);
      resolvePromise(code ?? 1);
    });
  });
}

function killChild(signal) {
  if (!child) return;
  try { process.kill(-child.pid, signal); }
  catch { try { child.kill(signal); } catch { /* already gone */ } }
}

async function runStep() {
  if (running || shuttingDown) { log('step skipped: previous run still active'); return; }
  running = true;
  try {
    // One budgeted step (spend toward daily target, then claim), then one
    // reclaim sweep for channels past their deadline. step.sh alone does
    // not reclaim, so escrow could otherwise sit locked.
    await runChild('step', 'bash', [join(APP_DIR, 'step.sh')], STEP_TIMEOUT_MS);
    if (!shuttingDown) {
      await runChild('reclaim', process.execPath,
        [join(APP_DIR, 'reclaim.mjs'), '--config', CONFIG_PATH, '--once'], 300000);
    }
  } finally {
    running = false;
  }
}

// Genuine chain-head monitoring while the bot is enabled: detects RPC
// outages between steps and logs a head at most every 10 minutes. Uses the
// built-in WebSocket (no extra dependency, negligible RAM). Not started in
// dry-run, and not a synthetic keep-alive ping.
function startHeadMonitor() {
  if (shuttingDown || ws) return;
  try {
    ws = new WebSocket(RPC_URL);
  } catch (e) {
    log(`monitor: WebSocket unavailable: ${e.message}`);
    return;
  }
  ws.addEventListener('open', () => {
    wsBackoffMs = 5000;
    ws.send(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'chain_subscribeNewHeads', params: [],
    }));
    log('monitor: subscribed to new heads');
  });
  ws.addEventListener('message', (ev) => {
    const now = Date.now();
    if (now - lastHeadLogAt < 10 * 60 * 1000) return;
    try {
      const msg = JSON.parse(String(ev.data));
      const number = msg?.params?.result?.number;
      if (number) {
        lastHeadLogAt = now;
        log(`monitor: chain head ${number} (RPC reachable)`);
      }
    } catch { /* ignore non-JSON frames */ }
  });
  const onDown = () => {
    ws = null;
    if (shuttingDown) return;
    log(`monitor: connection closed, retry in ${Math.round(wsBackoffMs / 1000)}s`);
    setTimeout(startHeadMonitor, wsBackoffMs).unref();
    wsBackoffMs = Math.min(wsBackoffMs * 2, 5 * 60 * 1000);
  };
  ws.addEventListener('close', onDown);
  ws.addEventListener('error', () => { try { ws.close(); } catch { /* noop */ } });
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal}, shutting down`);
  if (timer) clearInterval(timer);
  try { ws?.close(); } catch { /* noop */ }
  killChild('SIGTERM');
  setTimeout(() => killChild('SIGKILL'), 20000).unref();
  // Remove tmpfs passfile; never delete an owner-uploaded volume passfile.
  if (passfilePath && passfilePath.startsWith('/dev/shm/')) {
    try { rmSync(passfilePath, { force: true }); } catch { /* noop */ }
  }
  try { rmSync(LOCK_PATH, { force: true }); } catch { /* noop */ }
  setTimeout(() => process.exit(0), child ? 21000 : 100).unref();
  if (!child) process.exit(0);
}

async function main() {
  ensureDirs();
  if (!acquireLock()) {
    log('another wrapper instance holds the lock; exiting');
    process.exit(0);
  }
  materializePassfile();
  await maybeCreateWallet();
  ensureConfig();
  syncConfigPassfile();

  const problems = readiness();
  log(`flopinowzki railway wrapper: preset=${PRESET} interval=${INTERVAL_MS / 1000}s data=${DATA_DIR}`);
  if (problems.length) {
    log('DRY-RUN / INACTIVE — no claim, session, reclaim, or WSS will run. Missing:');
    for (const p of problems) log(`  - ${p}`);
    log('fix the above in Railway, then redeploy/restart. Idling without crash-loop.');
    timer = setInterval(() => {
      log('still inactive (dry-run); waiting for configuration');
    }, 60 * 60 * 1000);
    return;
  }

  log('ACTIVE: wallet configured, bot enabled. First step now, then every interval.');
  startHeadMonitor();
  await runStep();
  timer = setInterval(() => { runStep().catch((e) => log(`step error: ${e.message}`)); }, INTERVAL_MS);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
main().catch((e) => {
  log(`fatal: ${e.message}`);
  // Stay up in a quiet idle instead of crash-looping on Railway.
  setInterval(() => log('idle after fatal error; fix configuration and redeploy'), 3600000);
});
