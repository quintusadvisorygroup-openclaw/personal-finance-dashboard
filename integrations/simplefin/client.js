'use strict';

const fs   = require('fs');
const path = require('path');

const ACCESS_URL_PATH = path.join(__dirname, '.access-url');

function getAccessUrl() {
  if (!fs.existsSync(ACCESS_URL_PATH)) {
    throw new Error('No SimpleFIN access URL. Did you forget to claim the Setup Token?');
  }
  return fs.readFileSync(ACCESS_URL_PATH, 'utf8').trim();
}

/**
 * Fetch all accounts (balances + recent transactions) from SimpleFIN Bridge.
 * @param {object} opts
 * @param {number} [opts.daysBack=14] number of days of transactions to fetch
 * @param {boolean} [opts.balancesOnly=false] if true, skip transactions
 */
async function fetchAccounts({ daysBack = 14, balancesOnly = false } = {}) {
  const accessUrl = getAccessUrl();

  // Split out Basic Auth credentials from the URL
  const u = new URL(accessUrl);
  const username = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  const baseUrl  = `${u.protocol}//${u.host}${u.pathname.replace(/\/$/, '')}`;

  const params = new URLSearchParams();
  params.set('version', '2');
  if (balancesOnly) {
    params.set('balances-only', '1');
  } else {
    const startDate = Math.floor((Date.now() - daysBack * 86400000) / 1000);
    params.set('start-date', String(startDate));
  }

  const url = `${baseUrl}/accounts?${params.toString()}`;
  const auth = Buffer.from(`${username}:${password}`).toString('base64');

  const resp = await fetch(url, {
    headers: { 'Authorization': `Basic ${auth}` },
    redirect: 'follow',
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`SimpleFIN error ${resp.status}: ${body.slice(0, 200)}`);
  }

  const data = await resp.json();
  if (data.errors?.length)  console.warn('SimpleFIN errors:', data.errors);
  if (data.errlist?.length) console.warn('SimpleFIN errlist:', data.errlist);
  return data;
}

module.exports = { fetchAccounts, getAccessUrl };
