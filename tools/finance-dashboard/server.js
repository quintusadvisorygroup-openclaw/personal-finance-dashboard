/**
 * Personal Finance Dashboard — VPS Server
 * Port 3005
 *
 * Static HTML + JSON snapshot served behind basic auth.
 * Data is pushed nightly from the Mac mini.
 */
'use strict';

const express = require('express');
const path    = require('path');
const fs      = require('fs');

const PORT             = process.env.PORT || 3005;
const DATA_DIR         = process.env.DATA_DIR || '/var/www/personal-finance/data';
const STATIC_DIR       = process.env.STATIC_DIR || '/var/www/personal-finance/public';
const PASSWORD         = process.env.FINANCE_PASSWORD || 'YOUR_DASHBOARD_PASSWORD';
const WEBHOOK_URL      = process.env.FINANCE_REFRESH_WEBHOOK_URL || '';
const WEBHOOK_SECRET   = process.env.FINANCE_REFRESH_WEBHOOK_SECRET || '';

// ── Auth middleware ──────────────────────────────────────────────────────────

function requireAuth(req, res, next) {
  const auth = req.headers['authorization'];
  if (auth && auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString();
    const pw = decoded.split(':').slice(1).join(':');
    if (pw === PASSWORD) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Your Household Finances"');
  res.status(401).send('Unauthorized');
}

// ── App ──────────────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());
app.use(requireAuth);

// API: snapshot data
app.get('/api/snapshot', (req, res) => {
  try {
    const file = path.join(DATA_DIR, 'finance-snapshot.json');
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'No snapshot yet' });
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    res.set('Cache-Control', 'no-store').json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// API: per-account transactions (drill-down view)
app.get('/api/account-transactions', (req, res) => {
  try {
    const last4 = String(req.query.last4 || '').slice(0, 4);
    if (!/^\d{4}$/.test(last4)) return res.status(400).json({ error: 'Invalid last4' });
    const file = path.join(DATA_DIR, 'finance-snapshot.json');
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'No snapshot yet' });
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const acct = data.household?.accountTransactions?.[last4];
    if (!acct) return res.status(404).json({ error: 'Account not found' });
    res.set('Cache-Control', 'no-store').json({
      generatedAt: data.generatedAt,
      ...acct,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/history', (req, res) => {
  try {
    const file = path.join(DATA_DIR, 'finance-history.json');
    if (!fs.existsSync(file)) return res.json({ days: {} });
    res.set('Cache-Control', 'no-store').sendFile(file);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// API: trigger a fresh snapshot — POSTs to Mac mini webhook if configured,
// falls back to refresh-request.json flag for backwards compatibility.
app.post('/api/refresh', async (req, res) => {
  try {
    const requestedAt = new Date().toISOString();

    if (WEBHOOK_URL && WEBHOOK_SECRET) {
      // New path: push to Mac mini directly via webhook
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10000);
      try {
        const r = await fetch(WEBHOOK_URL, {
          method: 'POST',
          headers: { 'X-Refresh-Token': WEBHOOK_SECRET, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestedAt }),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        if (r.status === 202) return res.json({ ok: true, mode: 'webhook', requestedAt });
        return res.status(502).json({ error: `Webhook returned ${r.status}` });
      } catch (e) {
        clearTimeout(timer);
        return res.status(502).json({ error: `Webhook unreachable: ${e.message}` });
      }
    }

    // Legacy path: write flag for Mac mini poller
    const flag = path.join(DATA_DIR, 'refresh-request.json');
    fs.writeFileSync(flag, JSON.stringify({ requestedAt }));
    res.json({ ok: true, mode: 'polling', requestedAt });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// API: check if a refresh is pending (legacy polling path — kept for compat)
app.get('/api/refresh-status', (req, res) => {
  try {
    const flag = path.join(DATA_DIR, 'refresh-request.json');
    if (!fs.existsSync(flag)) return res.json({ pending: false });
    const data = JSON.parse(fs.readFileSync(flag, 'utf8'));
    const ageMs = Date.now() - new Date(data.requestedAt).getTime();
    if (ageMs > 10 * 60 * 1000) {
      fs.unlinkSync(flag);
      return res.json({ pending: false });
    }
    res.json({ pending: true, requestedAt: data.requestedAt });
  } catch (e) {
    res.json({ pending: false });
  }
});

app.get('/health', (req, res) => res.json({ ok: true, ts: Date.now() }));

// Static files
app.use(express.static(STATIC_DIR, { maxAge: 0 }));

app.listen(PORT, () => console.log(`Finance dashboard listening on :${PORT}`));
