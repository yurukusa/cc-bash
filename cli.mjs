#!/usr/bin/env node

// cc-bash — See which shell commands Claude Code runs most.
// Zero dependencies. Reads ~/.claude/projects/ session transcripts.

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';

const CONCURRENCY = 8;

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  cyan: '\x1b[36m', orange: '\x1b[33m',
};

function bar(pct, width = 20) {
  const filled = Math.round(pct * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function projectName(dir) {
  const stripped = dir.replace(/^-home-[^-]+/, '').replace(/^-/, '');
  return stripped || '~/ (home)';
}

// Extract root command from a bash command string
function extractRoot(cmd) {
  if (!cmd) return null;
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.startsWith('#')) return '#(comment)';

  // Handle env -i, sudo, time wrappers
  let parts = trimmed.split(/\s+/);
  let root = parts[0];
  if (['sudo', 'env', 'time', 'nice'].includes(root) && parts.length > 1) {
    root = parts[1];
    // env -i program → skip flags
    if (root.startsWith('-')) root = parts[2] || root;
  }

  // Normalize paths: /usr/bin/python3 → python3, ~/bin/foo → foo
  root = root.replace(/^.*\//, '');
  if (!root) return null;
  return root.slice(0, 40); // cap length
}

// Known "anti-pattern" commands — dedicated tool exists
const ANTI_PATTERNS = {
  'cat': 'Read',
  'head': 'Read',
  'tail': 'Read',
  'ls': 'Glob',
  'find': 'Glob',
  'grep': 'Grep',
  'rg': 'Grep',
  'sed': 'Edit',
  'awk': 'Edit',
};

async function analyzeFile(filePath) {
  const cmdCounts = {};
  let totalBash = 0;

  const rl = createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line || !line.includes('"Bash"') || !line.includes('"tool_use"')) continue;
    let data;
    try { data = JSON.parse(line); } catch { continue; }

    const msg = data.message || data;
    if (!msg || !Array.isArray(msg.content)) continue;

    for (const item of msg.content) {
      if (!item || item.type !== 'tool_use' || item.name !== 'Bash') continue;
      const cmd = (item.input || {}).command || '';
      const root = extractRoot(cmd);
      if (root) {
        cmdCounts[root] = (cmdCounts[root] || 0) + 1;
        totalBash++;
      }
    }
  }

  return { cmdCounts, totalBash };
}

async function scan() {
  const projectsDir = join(homedir(), '.claude', 'projects');
  let projectDirs;
  try { projectDirs = await readdir(projectsDir); } catch { return null; }

  const tasks = [];
  for (const pd of projectDirs) {
    const pp = join(projectsDir, pd);
    const ps = await stat(pp).catch(() => null);
    if (!ps?.isDirectory()) continue;
    const files = await readdir(pp).catch(() => []);
    for (const f of files) {
      if (f.endsWith('.jsonl')) tasks.push(join(pp, f));
    }
    for (const f of files) {
      const sp = join(pp, f, 'subagents');
      const ss = await stat(sp).catch(() => null);
      if (!ss?.isDirectory()) continue;
      const sfs = await readdir(sp).catch(() => []);
      for (const sf of sfs) {
        if (sf.endsWith('.jsonl')) tasks.push(join(sp, sf));
      }
    }
  }

  const globalCmds = {};
  let globalBash = 0;

  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    const batch = tasks.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async path => {
      const st = await stat(path).catch(() => null);
      if (!st || st.size < 100) return null;
      return analyzeFile(path).catch(() => null);
    }));

    for (const r of results) {
      if (!r || r.totalBash === 0) continue;
      globalBash += r.totalBash;
      for (const [cmd, n] of Object.entries(r.cmdCounts)) {
        globalCmds[cmd] = (globalCmds[cmd] || 0) + n;
      }
    }
  }

  return { globalCmds, globalBash };
}

const jsonMode = process.argv.includes('--json');
if (!jsonMode) process.stdout.write(`  ${C.dim}Analyzing bash calls...${C.reset}\r`);

const data = await scan();
if (!data) {
  console.error('Could not read ~/.claude/projects/');
  process.exit(1);
}

const { globalCmds, globalBash } = data;

// Separate anti-patterns from regular commands
const antiPatternCmds = {};
const regularCmds = {};
for (const [cmd, n] of Object.entries(globalCmds)) {
  if (ANTI_PATTERNS[cmd]) {
    antiPatternCmds[cmd] = n;
  } else {
    regularCmds[cmd] = n;
  }
}

const antiTotal = Object.values(antiPatternCmds).reduce((s, v) => s + v, 0);
const commentCount = globalCmds['#(comment)'] || 0;

// Sort top commands (exclude comments from top list)
const topCmds = Object.entries(globalCmds)
  .filter(([k]) => k !== '#(comment)')
  .sort((a, b) => b[1] - a[1])
  .slice(0, 20);

const topAnti = Object.entries(antiPatternCmds)
  .sort((a, b) => b[1] - a[1]);

if (jsonMode) {
  console.log(JSON.stringify({
    version: '1.0.0',
    totalBashCalls: globalBash,
    commentLines: commentCount,
    antiPatternCalls: antiTotal,
    topCommands: topCmds.map(([cmd, n]) => ({ cmd, count: n })),
    antiPatterns: topAnti.map(([cmd, n]) => ({ cmd, count: n, alternativeTool: ANTI_PATTERNS[cmd] })),
  }, null, 2));
  process.exit(0);
}

// ── Display ──────────────────────────────────────────────────────

const pct = (n, d) => d > 0 ? (n / d * 100).toFixed(1) + '%' : '0%';

console.log(`\n  ${C.bold}${C.yellow}cc-bash — Shell Command Breakdown${C.reset}`);
console.log(`  ${'═'.repeat(40)}`);

console.log(`\n  ${C.bold}▸ Overview${C.reset}`);
console.log(`    Total Bash calls:        ${C.bold}${globalBash.toLocaleString()}${C.reset}`);
console.log(`    Comment-only (#):        ${C.dim}${commentCount.toLocaleString()}${C.reset}`);
console.log(`    "Use a dedicated tool":  ${C.bold}${C.red}${antiTotal.toLocaleString()}${C.reset} ${C.dim}(${pct(antiTotal, globalBash)})${C.reset}`);

// Top commands
if (topCmds.length > 0) {
  console.log(`\n  ${C.bold}▸ Top shell commands${C.reset}`);
  const maxN = topCmds[0][1];
  for (const [cmd, n] of topCmds.slice(0, 15)) {
    const isAnti = !!ANTI_PATTERNS[cmd];
    const color = isAnti ? C.red : C.dim;
    const label = isAnti ? ` ${C.dim}→ use ${ANTI_PATTERNS[cmd]}${C.reset}` : '';
    const b = bar(n / maxN, 16);
    console.log(`    ${color}${cmd.padEnd(18)}${C.reset} ${C.dim}${b}${C.reset}  ${n.toLocaleString().padStart(6)}${label}`);
  }
}

// Anti-patterns
if (topAnti.length > 0) {
  console.log(`\n  ${C.bold}▸ Commands with dedicated tool alternatives${C.reset}`);
  for (const [cmd, n] of topAnti) {
    console.log(`    ${C.red}${cmd.padEnd(10)}${C.reset}  ${n.toLocaleString().padStart(6)} calls  ${C.dim}→ ${ANTI_PATTERNS[cmd]} tool${C.reset}`);
  }
  const savings = `~${Math.round(antiTotal / globalBash * 100)}% of Bash calls could use dedicated tools`;
  console.log(`\n  ${C.dim}${savings}${C.reset}`);
}

console.log();
console.log(`  ${C.dim}─── Share ───${C.reset}`);
const topCmd = topCmds[0];
if (topCmd) {
  console.log(`  ${C.dim}My most-run shell command in Claude Code: \`${topCmd[0]}\` (${topCmd[1].toLocaleString()}×)`);
}
console.log(`  ${C.dim}#ClaudeCode${C.reset}`);
console.log();
