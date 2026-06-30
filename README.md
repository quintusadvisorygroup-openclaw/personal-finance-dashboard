# Personal Finance Dashboard — Setup Guide

A self-hosted finance dashboard that pulls live account balances + transactions from your bank(s) via **SimpleFIN Bridge**, processes them on your local machine, and pushes a daily snapshot to a VPS where a minimal Express app serves it behind a password-protected web UI.

**What you get:**
- Daily balance snapshot across checking, credit cards, and savings accounts
- Monthly spend tracking with a budget progress bar
- Savings goal progress bars (named buckets with targets)
- Group tracking (e.g. kids accounts, rental properties)
- Daily history trend lines
- One-click "Refresh Now" button that triggers a fresh pull on demand
- Password-protected URL served at your own domain over HTTPS (Cloudflare)

---

## Architecture Overview

```
Bank Accounts
     │
     ▼
SimpleFIN Bridge (cloud aggregator) ← $15/yr
     │
     ▼
snapshot.js  ─── runs on Mac mini (or any always-on computer) ──► data/finance-snapshot.json
     │                                                              data/finance-history.json
     ▼
push-snapshot.js  ────────────── SCP ──────────────────────────► VPS /var/www/personal-finance/data/
                                                                        │
                                                            server.js (Express + PM2)
                                                                        │
                                                            Nginx reverse proxy
                                                                        │
                                                          Cloudflare DNS + SSL
                                                                        │
                                                          https://money.yourdomain.com
```

The "Refresh Now" button on the dashboard sends a webhook to a tiny listener running locally on your Mac mini (via a Cloudflare tunnel), which immediately re-runs snapshot + push.

---

## Prerequisites

| Item | Notes |
|------|-------|
| Mac mini (or always-on Linux box) | Runs snapshot cron + webhook listener |
| VPS | $4–6/mo from DigitalOcean/Vultr/Hetzner — serves the dashboard |
| [SimpleFIN Bridge](https://bridge.simplefin.org) | $15/yr, supports most US banks |
| Domain name | For HTTPS. $10–12/yr (Cloudflare Registrar recommended) |
| Node.js ≥ 18 | On both local machine and VPS |
| PM2 | On VPS: `npm install -g pm2` |
| Nginx | On VPS |
| Cloudflare account | Free tier — handles DNS + SSL |
| SSH key pair | For SCP push from Mac to VPS |

---

## Step 1: SimpleFIN Setup

1. Go to [bridge.simplefin.org](https://bridge.simplefin.org) and create an account ($15/yr)
2. Add your bank accounts through the SimpleFIN web UI
3. In the SimpleFIN dashboard, generate a **Setup Token**
4. Claim it to get your **Access URL** — it looks like:
   ```
   https://USER:PASSWORD@beta-bridge.simplefin.org/simplefin
   ```
5. Save it to a file (kept out of git):
   ```bash
   echo "https://USER:PASSWORD@beta-bridge.simplefin.org/simplefin" \
     > integrations/simplefin/.access-url
   chmod 600 integrations/simplefin/.access-url
   ```

> **Note:** SimpleFIN connections to some banks (notably Chase) need periodic manual re-auth at the bridge website. The dashboard includes a stale-data banner that prompts you when any account hasn't refreshed in >12h.

---

## Step 2: Project Structure

```
finance-dashboard/                     ← repo root
├── integrations/
│   └── simplefin/
│       ├── client.js                  ← SimpleFIN API wrapper
│       ├── goals.json                 ← account nicknames, goals, groups
│       └── .access-url                ← SECRET — never commit
├── tools/
│   ├── finance-dashboard/
│   │   ├── server.js                  ← VPS Express app
│   │   ├── snapshot.js                ← pulls data, writes JSON
│   │   ├── push-snapshot.js           ← SCPs data to VPS
│   │   ├── ecosystem.config.js        ← PM2 config (VPS)
│   │   ├── package.json
│   │   └── public/
│   │       ├── index.html             ← main dashboard
│   │       └── transactions.html      ← drill-down view
│   └── finance-refresh-listener/
│       └── listener.js                ← local webhook for "Refresh Now"
└── data/                              ← gitignored — written at runtime
    ├── finance-snapshot.json
    └── finance-history.json
```

---

## Step 3: integrations/simplefin/client.js

```js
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

async function fetchAccounts({ daysBack = 14, balancesOnly = false } = {}) {
  const accessUrl = getAccessUrl();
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
```

---

## Step 4: integrations/simplefin/goals.json

This file maps **Ally bucket last-4 digits → nickname + goal amount**. Edit it to match your own accounts. You can find the last-4 from the SimpleFIN dashboard or from the snapshot output.

```json
{
  "_comment": "Map Ally bucket last-4 to nickname + goal. Edit anytime; snapshot picks up changes on next run.",
  "monthlyBudget": 5000,
  "ally": {
    "1234": { "name": "Emergency Fund",  "goal": 20000 },
    "5678": { "name": "Vacation Fund",   "goal": 5000  },
    "9012": { "name": "Home Repairs",    "goal": 15000 },
    "3456": { "name": "Rental Reserve",  "goal": 3000, "section": "rental" },
    "7890": { "name": "Kid 1",           "goal": null,  "group": "kids"    },
    "2345": { "name": "Kid 2",           "goal": null,  "group": "kids"    }
  },
  "groups": [
    {
      "id": "kids",
      "name": "Kids Savings",
      "emoji": "👶",
      "trackOnly": true,
      "goal": null
    }
  ],
  "hideAccounts": []
}
```

**Fields:**
- `monthlyBudget` — your CC monthly spend target (shown in the spending section)
- `ally.<last4>.name` — nickname shown on dashboard
- `ally.<last4>.goal` — dollar target; `null` = track-only
- `ally.<last4>.section` — `"rental"` moves it out of main savings into a Rentals section
- `ally.<last4>.group` — groups accounts under a combined group card
- `groups` — defines group display names/emojis
- `hideAccounts` — last-4 list to completely hide (sub-dollar, closed, ignored accounts)

> **Tip:** Run the snapshot once (`node tools/finance-dashboard/snapshot.js`) and look at the console output to see all your accounts and their last-4 before filling this in.

---

## Step 5: snapshot.js

This is the main data-pull script. It's account-agnostic — it categorizes accounts by name keywords. **You may need to adjust the `categorize()` and `organize()` functions** if you use different banks.

The defaults auto-detect:
- **Chase** accounts (credit cards)
- **USAA** accounts (checking)
- **Ally** savings buckets (savings goals)

To add your own banks, edit the `organize()` function:

```js
function organize(account) {
  const org  = (account.org?.name || '').toLowerCase();
  const name = (account.name || '').toLowerCase();

  // Add your banks here:
  if (/chase/.test(org)   || /chase/.test(name))   return 'Chase';
  if (/usaa/.test(org)    || /usaa/.test(name))     return 'USAA';
  if (/ally/.test(org)    || /ally/.test(name))     return 'Ally';
  if (/fidelity/.test(org))                         return 'Fidelity';
  // etc.

  return account.org?.name || 'Unknown';
}
```

The "household spending" section assumes one checking account (USAA by default) and credit cards (Chase by default). To change which bank is your "spending hub" checking account, update this line in snapshot.js:

```js
const usaaChecking = visible.find(a => a.bank === 'YOUR_BANK' && a.category === 'checking');
const chaseCards   = visible.filter(a => a.bank === 'YOUR_CC_BANK' && a.category === 'credit_card');
```

---

## Step 6: push-snapshot.js

Replace the three config constants at the top:

```js
const VPS_HOST = 'root@YOUR_VPS_IP';
const VPS_DIR  = '/var/www/personal-finance/data';
const SSH_KEY  = `${process.env.HOME}/.ssh/id_ed25519`;  // adjust if needed
```

Make sure your SSH key is authorized on the VPS:
```bash
ssh-copy-id -i ~/.ssh/id_ed25519.pub root@YOUR_VPS_IP
```

---

## Step 7: VPS Setup

SSH into your VPS and run:

```bash
# Create directory structure
mkdir -p /var/www/personal-finance/{data,public}

# Copy server.js and public/ from your repo (or clone/scp the repo)
# Then:
cd /var/www/personal-finance
npm install express

# Install PM2
npm install -g pm2

# Create ecosystem.config.js (see below)
# Start the app
pm2 start ecosystem.config.js
pm2 save
pm2 startup   # follow the printed systemd command to auto-restart on reboot
```

**ecosystem.config.js** (on VPS, NO secrets in git — create manually):

```js
module.exports = {
  apps: [{
    name: 'personal-finance',
    script: 'server.js',
    cwd: '/var/www/personal-finance',
    env: {
      PORT: 3007,
      DATA_DIR: '/var/www/personal-finance/data',
      STATIC_DIR: '/var/www/personal-finance/public',
      FINANCE_PASSWORD: 'GENERATE_A_STRONG_RANDOM_PASSWORD',
      FINANCE_REFRESH_WEBHOOK_URL: 'https://finance-refresh.yourdomain.com/refresh',
      FINANCE_REFRESH_WEBHOOK_SECRET: 'GENERATE_A_STRONG_RANDOM_SECRET'
    }
  }]
};
```

Generate the password and secret:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Run it twice — one for the password, one for the webhook secret.

**Security hardening:**
```bash
# Block direct port access (go through Nginx only)
ufw deny 3007/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 22/tcp
ufw enable
```

Also change server.js `app.listen(PORT, ...)` to `app.listen(PORT, '127.0.0.1', ...)` to bind localhost only.

---

## Step 8: Nginx on VPS

Install and configure:

```bash
apt install nginx -y
```

Create `/etc/nginx/sites-available/personal-finance`:

```nginx
server {
    listen 80;
    server_name money.yourdomain.com yourdomain.com www.yourdomain.com;

    location / {
        proxy_pass         http://127.0.0.1:3007;
        proxy_http_version 1.1;
        proxy_set_header   Host $host;
        proxy_set_header   X-Real-IP $remote_addr;
        proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;
    }
}
```

Enable it:
```bash
ln -s /etc/nginx/sites-available/personal-finance /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
```

---

## Step 9: Cloudflare DNS + SSL

1. Add your domain to Cloudflare (free plan is fine)
2. Create **DNS A records** pointing to your VPS IP (with orange cloud / proxied):
   - `@` (root) → `YOUR_VPS_IP`
   - `www` → `YOUR_VPS_IP`
   - `money` → `YOUR_VPS_IP`
3. In Cloudflare SSL/TLS settings, set mode to **Flexible** (Cloudflare handles HTTPS → Nginx receives HTTP)

That's it — Cloudflare handles the certificate automatically.

> **Better option (optional):** Use **Full (strict)** mode with a [Cloudflare Origin Certificate](https://developers.cloudflare.com/ssl/origin-configuration/origin-ca/) for end-to-end encryption. More secure but requires installing the cert on your Nginx config.

---

## Step 10: "Refresh Now" Webhook Listener (local machine)

This is optional but makes the dashboard's "Refresh" button actually work on-demand instead of waiting for the next cron. It runs a tiny HTTP server locally and exposes it via a **Cloudflare Tunnel**.

**tools/finance-refresh-listener/listener.js** — key config:

```js
const PORT         = 3017;           // local only, never exposed directly
const WEBHOOK_SECRET = process.env.FINANCE_REFRESH_WEBHOOK_SECRET
                    || 'YOUR_WEBHOOK_SECRET';  // same as VPS env var
```

**Cloudflare Tunnel setup:**

```bash
# Install cloudflared
brew install cloudflared

# Authenticate
cloudflared tunnel login

# Create a tunnel
cloudflared tunnel create finance-refresh

# Create config ~/.cloudflared/config.yml
cat > ~/.cloudflared/config.yml << 'EOF'
tunnel: <YOUR_TUNNEL_ID>
credentials-file: /Users/YOUR_USER/.cloudflared/<TUNNEL_ID>.json

ingress:
  - hostname: finance-refresh.yourdomain.com
    service: http://127.0.0.1:3017
  - service: http_status:404
EOF

# Add DNS record
cloudflared tunnel route dns finance-refresh finance-refresh.yourdomain.com

# Run it (or set up as a launchd/systemd service)
cloudflared tunnel run finance-refresh
```

On VPS, set `FINANCE_REFRESH_WEBHOOK_URL=https://finance-refresh.yourdomain.com/refresh` in `ecosystem.config.js`.

---

## Step 11: Schedule the Daily Snapshot

**On your local machine**, add a cron job (or use your scheduler of choice):

```bash
# Run daily at 6:00 AM
0 6 * * * cd /path/to/your/repo && node tools/finance-dashboard/snapshot.js && node tools/finance-dashboard/push-snapshot.js >> ~/Library/Logs/finance-snapshot.log 2>&1
```

Or create a launchd plist for macOS — more reliable than cron for sleeping Macs.

---

## Step 12: Seed the VPS Static Files

The `public/` folder (index.html + transactions.html) lives in your repo. You need to get it onto the VPS. Options:

1. **SCP**: `scp -r tools/finance-dashboard/public/ root@YOUR_VPS_IP:/var/www/personal-finance/public/`
2. **Git clone** the repo on the VPS and symlink `public/`
3. Add it to `push-snapshot.js` as a one-time or rolling sync

---

## Customizing the Dashboard

### index.html

At the top of the `<script>` block, change the title:
```html
<h1>🏠 My Household <small>Finances</small></h1>
```

The "Monthly Spending" section auto-detects USAA + Chase. If you use different banks, update the display labels in the HTML and change the bank detection in `snapshot.js`.

### Adding/Removing Sections

The snapshot JSON has three top-level sections: `household`, `savings`, `rentals`. You can add custom sections by:
1. Extending `snapshot.js` to build the section object
2. Adding the rendering block to `index.html`

### Stale Data Banner

The banner appears automatically if any account's `balanceDate` is >12h old. The link points to SimpleFIN's website where you can manually re-auth a broken bank connection. No config needed.

---

## Security Checklist

- [ ] `.access-url` is in `.gitignore` (never commit your SimpleFIN credentials)
- [ ] `ecosystem.config.js` is NOT in git (it contains your dashboard password + webhook secret)
- [ ] VPS port 3007 is blocked by UFW (only 80/443 open)
- [ ] Node app binds to `127.0.0.1` only, not `0.0.0.0`
- [ ] Dashboard password is randomly generated (not something like `password123`)
- [ ] Webhook secret is a long random hex string
- [ ] SSH key used for SCP has no passphrase (or use ssh-agent)

---

## Cost Summary

| Item | Cost |
|------|------|
| SimpleFIN Bridge | $15/yr |
| Domain name | ~$10/yr |
| VPS (DigitalOcean Droplet, $4/mo plan) | ~$48/yr |
| Cloudflare (free plan) | $0 |
| **Total** | **~$73/yr (~$6/mo)** |

---

## Troubleshooting

**SimpleFIN returns stale data**
→ Log into bridge.simplefin.org and manually re-auth the affected bank. Chase in particular needs this every few months.

**Dashboard shows "No snapshot yet"**
→ Run `node tools/finance-dashboard/snapshot.js` locally, confirm it succeeds, then run `node tools/finance-dashboard/push-snapshot.js`. Check VPS `/var/www/personal-finance/data/` for the JSON file.

**Refresh button does nothing**
→ Check that `cloudflared tunnel run finance-refresh` is running locally, and that the `FINANCE_REFRESH_WEBHOOK_URL` env var on the VPS matches your tunnel hostname.

**Accounts showing up as "Unknown"**
→ Add the bank name to the `organize()` function in `snapshot.js`. Log `rawAccounts` to see what `account.org.name` actually returns from SimpleFIN.

**Goals not showing**
→ Check `goals.json` — the `last4` keys must match what SimpleFIN returns in the account name (e.g. `"Checking (...1234)"` → key is `"1234"`).
