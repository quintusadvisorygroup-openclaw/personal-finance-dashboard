#!/usr/bin/env node
/**
 * finance-refresh-listener.js
 * Tiny webhook listener. Receives a POST /refresh from the VPS dashboard
 * "Refresh Now" button, validates a shared HMAC secret, and kicks off
 * snapshot.js + push-snapshot.js immediately.
 *
 * Port: 3017 (local only, exposed via Cloudflare tunnel)
 * Auth: X-Refresh-Token header must match Keychain secret
 * Managed by: LaunchAgent com.home.finance-refresh-listener
 */
'use strict';

const http       = require('http');
const { execSync, spawn } = require('child_process');
const path       = require('path');
const fs         = require('fs');

const PORT         = 3017;
const SNAPSHOT_DIR = path.resolve(__dirname, '../finance-dashboard');
const LOG_FILE     = path.join(process.env.HOME, 'Library/Logs/finance-refresh-listener.log');

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try { fs.appendFileSync(LOG_FILE, line); } catch {}
}

function getSecret() {
  try {
    return execSync(
      'security find-generic-password -s "openclaw-home" -a "finance-refresh-webhook-secret" -w',
      { stdio: 'pipe' }
    ).toString().trim();
  } catch {
    throw new Error('Keychain read failed for finance-refresh-webhook-secret');
  }
}

let running = false;

function runRefresh() {
  if (running) {
    log('Refresh already in progress — skipping duplicate request');
    return;
  }
  running = true;
  log('Starting snapshot + push...');

  const proc = spawn('node', [
    path.join(SNAPSHOT_DIR, 'snapshot.js'),
  ], { cwd: SNAPSHOT_DIR, stdio: 'inherit' });

  proc.on('close', code => {
    if (code !== 0) {
      log(`❌ snapshot.js exited ${code}`);
      running = false;
      return;
    }
    const push = spawn('node', [
      path.join(SNAPSHOT_DIR, 'push-snapshot.js'),
    ], { cwd: SNAPSHOT_DIR, stdio: 'inherit' });

    push.on('close', code2 => {
      if (code2 !== 0) log(`❌ push-snapshot.js exited ${code2}`);
      else log('✅ Refresh complete');
      running = false;
    });
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/refresh') {
    res.writeHead(404).end('Not found');
    return;
  }

  let secret;
  try { secret = getSecret(); } catch (e) {
    log('ERROR: ' + e.message);
    res.writeHead(500).end('Server error');
    return;
  }

  const provided = req.headers['x-refresh-token'];
  if (!provided || provided !== secret) {
    log(`WARN: Unauthorized refresh attempt from ${req.socket.remoteAddress}`);
    res.writeHead(401).end('Unauthorized');
    return;
  }

  res.writeHead(202).end('Accepted');
  log(`Refresh triggered by authenticated request`);
  runRefresh();
});

server.listen(PORT, '127.0.0.1', () => {
  log(`finance-refresh-listener running on 127.0.0.1:${PORT}`);
});

process.on('SIGTERM', () => { log('SIGTERM — shutting down'); server.close(); process.exit(0); });
process.on('SIGINT',  () => { log('SIGINT — shutting down');  server.close(); process.exit(0); });
