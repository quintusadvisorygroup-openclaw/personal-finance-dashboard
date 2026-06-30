#!/usr/bin/env node
/**
 * Pushes the finance snapshot + history JSON to the VPS atomically.
 * Run after snapshot.js.
 */
'use strict';

const path    = require('path');
const fs      = require('fs');
const { execSync } = require('child_process');

const VPS_HOST   = 'root@YOUR_VPS_IP';
const VPS_DIR    = '/var/www/personal-finance/data';
const SSH_KEY    = `${process.env.HOME}/.ssh/id_ed25519`;

const DATA_DIR      = path.join(__dirname, '../../data');
const SNAP_LOCAL    = path.join(DATA_DIR, 'finance-snapshot.json');
const HISTORY_LOCAL = path.join(DATA_DIR, 'finance-history.json');

function pushFile(local, remoteName) {
  if (!fs.existsSync(local)) { console.log(`  Skip ${remoteName}: local missing`); return; }
  const remote = `${VPS_DIR}/${remoteName}`;
  const tmp    = `${remote}.tmp`;
  console.log(`  → ${remoteName}`);
  execSync(`scp -i ${SSH_KEY} -o StrictHostKeyChecking=no ${local} ${VPS_HOST}:${tmp}`, { stdio: 'pipe' });
  execSync(`ssh -i ${SSH_KEY} -o StrictHostKeyChecking=no ${VPS_HOST} mv ${tmp} ${remote}`, { stdio: 'pipe' });
}

function main() {
  console.log(`[${new Date().toISOString()}] Pushing finance snapshot to VPS...`);
  try {
    pushFile(SNAP_LOCAL, 'finance-snapshot.json');
    pushFile(HISTORY_LOCAL, 'finance-history.json');
    console.log('  ✅ Pushed successfully');
  } catch (e) {
    console.error('  ❌ Push failed:', e.stderr?.toString() || e.message);
    process.exit(1);
  }
}

main();
