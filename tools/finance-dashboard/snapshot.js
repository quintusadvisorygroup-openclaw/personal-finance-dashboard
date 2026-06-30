#!/usr/bin/env node
/**
 * Personal Finance Snapshot (v2)
 *
 * Pulls balances + recent transactions from SimpleFIN Bridge.
 * Groups into two functional sections:
 *   - household: USAA Checking + Chase CCs (monthly spending hub)
 *   - savings:   Ally buckets w/ goals (long-term)
 * Merges goal config from integrations/simplefin/goals.json.
 *
 * Writes:
 *   data/finance-snapshot.json   — current state
 *   data/finance-history.json    — append-only daily history
 */
'use strict';

const fs   = require('fs');
const path = require('path');

const { fetchAccounts } = require('../../integrations/simplefin/client.js');

const DATA_DIR     = path.join(__dirname, '../../data');
const SNAP_PATH    = path.join(DATA_DIR, 'finance-snapshot.json');
const HISTORY_PATH = path.join(DATA_DIR, 'finance-history.json');
const GOALS_PATH   = path.join(__dirname, '../../integrations/simplefin/goals.json');

// ── Categorization ──────────────────────────────────────────────────────────

function categorize(account) {
  const name = (account.name || '').toUpperCase();
  if (/VISA|MASTERCARD|CARD|BONVOY|REWARDS/.test(name) && parseFloat(account.balance) <= 0) return 'credit_card';
  if (/CHECKING/.test(name)) return 'checking';
  if (/SAVINGS/.test(name) || /SPENDING/.test(name)) return 'savings';
  if (/LOAN|MORTGAGE|HELOC/.test(name)) return 'loan';
  return parseFloat(account.balance) < 0 ? 'credit_card' : 'savings';
}

function organize(account) {
  const org = (account.org?.name || '').toLowerCase();
  const name = (account.name || '').toLowerCase();
  if (/chase/.test(org) || /chase|bonvoy|cash rewards/.test(name)) return 'Chase';
  if (/usaa/.test(org)  || /usaa/.test(name))                       return 'USAA';
  if (/ally/.test(org)  || /^spending|^savings/.test(name))         return 'Ally';
  return account.org?.name || 'Unknown';
}

function last4(name) {
  const m = (name || '').match(/\((\d{4})\)/);
  return m ? m[1] : '';
}

// ── Spend Calculation ───────────────────────────────────────────────────────

function dailySpendByDate(transactions) {
  const byDate = {};
  for (const t of transactions) {
    const amt = parseFloat(t.amount);
    if (amt >= 0) continue; // payments to card → ignore
    const d = new Date(t.posted * 1000);
    const key = d.toISOString().slice(0, 10);
    byDate[key] = (byDate[key] || 0) + Math.abs(amt);
  }
  return byDate;
}

// ── Goals Loader ────────────────────────────────────────────────────────────

function loadGoals() {
  try { return JSON.parse(fs.readFileSync(GOALS_PATH, 'utf8')); }
  catch (_) { return { ally: {}, hideAccounts: [], monthlyBudget: 0 }; }
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log(`[${new Date().toISOString()}] Personal finance snapshot v2...`);

  const goals = loadGoals();
  const hideSet = new Set(goals.hideAccounts || []);

  const data = await fetchAccounts({ daysBack: 30 });
  const rawAccounts = data.accounts || [];
  console.log(`  ${rawAccounts.length} accounts pulled`);

  // Normalize + tag
  const accounts = rawAccounts.map(a => {
    const txns = (a.transactions || []).map(t => ({
      id: t.id,
      posted: t.posted,
      amount: parseFloat(t.amount),
      description: t.description,
      pending: t.pending || false,
    }));
    const l4 = last4(a.name);
    return {
      id: a.id,
      last4: l4,
      bank: organize(a),
      name: a.name,
      category: categorize(a),
      balance: parseFloat(a.balance),
      availableBalance: a['available-balance'] != null ? parseFloat(a['available-balance']) : null,
      balanceDate: a['balance-date'],
      hidden: hideSet.has(l4),
      transactions: txns,
    };
  });

  const visible = accounts.filter(a => !a.hidden);

  // ── Section 1: Household Spending (USAA Checking + Chase CCs) ──────────
  const usaaChecking = visible.find(a => a.bank === 'USAA' && a.category === 'checking');
  const chaseCards   = visible.filter(a => a.bank === 'Chase' && a.category === 'credit_card');

  const checkingBal = usaaChecking?.balance || 0;
  const ccOwed      = chaseCards.reduce((s, c) => s + Math.abs(Math.min(c.balance, 0)), 0);
  const availableToSpend = checkingBal - ccOwed;

  const chaseTxns = chaseCards.flatMap(a => a.transactions);
  const dailySpend = dailySpendByDate(chaseTxns);

  const today = new Date();
  const todayKey = today.toISOString().slice(0, 10);
  const monthKey = todayKey.slice(0, 7);
  const sevenDaysAgo = new Date(today.getTime() - 7 * 86400000);
  const monthSpend = Object.entries(dailySpend).filter(([k]) => k.startsWith(monthKey)).reduce((s, [, v]) => s + v, 0);
  const weekSpend  = Object.entries(dailySpend).filter(([k]) => new Date(k) >= sevenDaysAgo).reduce((s, [, v]) => s + v, 0);
  const todaySpend = dailySpend[todayKey] || 0;

  // Recent transactions list (top 15 most recent charges across cards)
  const recentChases = chaseTxns
    .filter(t => t.amount < 0)
    .sort((a, b) => b.posted - a.posted)
    .slice(0, 15)
    .map(t => ({
      date: new Date(t.posted * 1000).toISOString().slice(0, 10),
      amount: Math.abs(t.amount),
      description: t.description,
      pending: t.pending,
    }));

  // ── Section 2: Savings Goals (Ally) ─────────────────────────────────────
  const allyAccounts = visible.filter(a => a.bank === 'Ally' && a.category === 'savings');

  // Tag every Ally account with its config (name, goal, group)
  const taggedAlly = allyAccounts.map(a => {
    const cfg = goals.ally?.[a.last4];
    return {
      last4: a.last4,
      name: cfg?.name || `Unnamed (${a.last4})`,
      named: !!cfg,
      balance: a.balance,
      goal: cfg?.goal || null,
      group: cfg?.group || null,
      section: cfg?.section || 'savings',
      progress: cfg?.goal ? (a.balance / cfg.goal) : null,
    };
  });

  // Rentals: shown in their own section, excluded from main savings
  const rentals = taggedAlly
    .filter(a => a.section === 'rental')
    .sort((a, b) => b.balance - a.balance);

  const individualGoals = taggedAlly
    .filter(a => a.named && !a.group && a.goal && a.section === 'savings')
    .sort((a, b) => (b.progress || 0) - (a.progress || 0));

  const groupDefs = goals.groups || [];
  const savingsGroups = groupDefs.map(gdef => {
    const members = taggedAlly
      .filter(a => a.group === gdef.id)
      .sort((a, b) => b.balance - a.balance);
    const balance = members.reduce((s, m) => s + m.balance, 0);
    return {
      id: gdef.id,
      name: gdef.name,
      emoji: gdef.emoji || '💰',
      trackOnly: !!gdef.trackOnly,
      goal: gdef.goal || null,
      balance,
      progress: gdef.goal ? (balance / gdef.goal) : null,
      members: members.map(m => ({ last4: m.last4, name: m.name, balance: m.balance })),
    };
  });

  const trackingOnly = taggedAlly
    .filter(a => a.named && !a.group && !a.goal && a.section === 'savings')
    .sort((a, b) => b.balance - a.balance);

  const unnamedGoals = taggedAlly
    .filter(a => !a.named)
    .sort((a, b) => b.balance - a.balance);

  // Total saved excludes rental accounts
  const savingsAccts = taggedAlly.filter(a => a.section === 'savings');
  const totalSaved = savingsAccts.reduce((s, a) => s + a.balance, 0);
  const totalGoals = individualGoals.reduce((s, g) => s + (g.goal || 0), 0)
                   + savingsGroups.reduce((s, g) => s + (g.goal || 0), 0);

  // ── Snapshot output ─────────────────────────────────────────────────────
  const snapshot = {
    generatedAt: new Date().toISOString(),
    schemaVersion: 2,
    household: {
      label: 'Monthly Spending',
      checking: usaaChecking ? {
        last4: usaaChecking.last4,
        bank: 'USAA',
        name: usaaChecking.name,
        balance: usaaChecking.balance,
        balanceDate: usaaChecking.balanceDate || null,
      } : null,
      creditCards: chaseCards.map(c => ({
        last4: c.last4,
        bank: 'Chase',
        name: c.name,
        balance: c.balance,
        owed: Math.abs(Math.min(c.balance, 0)),
        balanceDate: c.balanceDate || null,
      })),
      // Per-account transactions for drill-down (last 60 days)
      accountTransactions: Object.fromEntries(
        [usaaChecking, ...chaseCards].filter(Boolean).map(a => [
          a.last4,
          {
            last4: a.last4,
            bank: a.bank,
            name: a.name,
            balance: a.balance,
            transactions: (a.transactions || [])
              .sort((x, y) => y.posted - x.posted)
              .map(t => ({
                date: new Date(t.posted * 1000).toISOString().slice(0, 10),
                amount: t.amount,
                description: t.description,
                pending: t.pending,
              })),
          },
        ])
      ),
      availableToSpend,
      ccOwed,
      spend: {
        today: todaySpend,
        thisWeek: weekSpend,
        thisMonth: monthSpend,
        byDate: dailySpend,
        monthlyBudget: goals.monthlyBudget || 0,
      },
      recentCharges: recentChases,
    },
    savings: {
      label: 'Long-Term Savings',
      goals: individualGoals,
      groups: savingsGroups,
      tracking: trackingOnly,
      unnamed: unnamedGoals,
      totalSaved,
      totalGoals,
      progressOverall: totalGoals > 0 ? totalSaved / totalGoals : null,
    },
    rentals: {
      label: 'Rental Properties',
      accounts: rentals.map(r => ({
        last4: r.last4,
        name: r.name,
        balance: r.balance,
        goal: r.goal,
        progress: r.progress,
      })),
      total: rentals.reduce((s, r) => s + r.balance, 0),
    },
    netWorthLite: checkingBal + totalSaved - ccOwed,
  };

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SNAP_PATH, JSON.stringify(snapshot, null, 2));
  console.log(`  ✓ Wrote ${SNAP_PATH}`);

  // ── Append to history ──────────────────────────────────────────────────
  let history = { days: {} };
  try { history = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8')); } catch (_) {}

  history.days[todayKey] = {
    date: todayKey,
    capturedAt: snapshot.generatedAt,
    checking: checkingBal,
    savings: totalSaved,
    creditCardOwed: ccOwed,
    netWorthLite: snapshot.netWorthLite,
    spendToday: todaySpend,
    // per-bucket balances for goal trend lines
    bucketBalances: Object.fromEntries(allyAccounts.map(a => [a.last4, a.balance])),
  };
  fs.writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 2));
  console.log(`  ✓ Updated history (${Object.keys(history.days).length} days)`);

  console.log('\n  Summary:');
  console.log(`    💸 Available to spend: $${availableToSpend.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  console.log(`    💳 Chase CCs owed:     $${ccOwed.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  console.log(`    🛒 Spent this month:   $${monthSpend.toFixed(2)} / budget ${goals.monthlyBudget ? '$' + goals.monthlyBudget : 'n/a'}`);
  console.log(`    🎯 Savings goals:      ${individualGoals.length} individual, ${savingsGroups.length} groups, ${trackingOnly.length} tracking, ${unnamedGoals.length} unnamed`);
  console.log(`    💰 Total saved:        $${totalSaved.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} / $${totalGoals.toLocaleString('en-US')} goal`);
  console.log(`    📈 Net worth lite:     $${snapshot.netWorthLite.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
}

main().catch(e => {
  console.error('FATAL:', e.message);
  process.exit(1);
});
