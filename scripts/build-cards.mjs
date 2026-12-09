#!/usr/bin/env node
// Builds every SVG card used by the profile README (all three themes) from live GitHub data.
// No dependencies. Usage:
//   STATS_TOKEN=<token> node scripts/build-cards.mjs
// Env: STATS_TOKEN | GITHUB_TOKEN | GH_TOKEN, PROFILE_LOGIN (default igaaoai), PROFILE_NAME (default: name on the profile), OUT_DIR (default assets)
// Only aggregates are written (counts, language shares) — never repository names.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const LOGIN = process.env.PROFILE_LOGIN || 'igaaoai';
const TOKEN = process.env.STATS_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
const OUT = process.env.OUT_DIR || 'assets';
const EXCLUDE_LANGS = (process.env.EXCLUDE_LANGS || '').split(',').map((s) => s.trim()).filter(Boolean);

if (!TOKEN) {
  console.error('Set STATS_TOKEN (or GITHUB_TOKEN / GH_TOKEN).');
  process.exit(1);
}

const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans',Helvetica,Arial,sans-serif";
const MONO = "ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,'Liberation Mono',monospace";
const SERIF = "Georgia,'Iowan Old Style','Times New Roman',serif";

// ---------------------------------------------------------------- data

async function gql(query, variables = {}, attempt = 1) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-cards' },
    body: JSON.stringify({ query, variables }),
  });
  // GitHub's GraphQL API sometimes answers 502/503 or a secondary rate limit: wait and retry
  if ((res.status >= 500 || res.status === 429 || res.status === 403) && attempt < 4) {
    await new Promise((r) => setTimeout(r, 2000 * attempt));
    return gql(query, variables, attempt + 1);
  }
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(JSON.stringify(json.errors || json));
  return json.data;
}

const CAL = 'contributionCalendar{ totalContributions weeks{ contributionDays{ date contributionCount } } }';

async function fetchData() {
  const base = await gql(
    `query($login:String!){ user(login:$login){ name createdAt followers{totalCount}
      contributionsCollection{ contributionYears ${CAL} } } }`,
    { login: LOGIN },
  );
  const u = base.user;
  const recentWeeks = u.contributionsCollection.contributionCalendar.weeks;
  const pastYear = u.contributionsCollection.contributionCalendar.totalContributions;
  const years = u.contributionsCollection.contributionYears;
  const thisYear = new Date().getUTCFullYear();

  const days = new Map();
  let allTime = 0;
  let yearTotal = 0;
  let prs = 0;
  for (const y of years) {
    const d = await gql(
      `query($login:String!,$from:DateTime!,$to:DateTime!){ user(login:$login){
        contributionsCollection(from:$from,to:$to){ totalPullRequestContributions ${CAL} } } }`,
      { login: LOGIN, from: `${y}-01-01T00:00:00Z`, to: `${y}-12-31T23:59:59Z` },
    );
    const cc = d.user.contributionsCollection;
    allTime += cc.contributionCalendar.totalContributions;
    if (y === thisYear) {
      yearTotal = cc.contributionCalendar.totalContributions;
      prs = cc.totalPullRequestContributions;
    }
    for (const w of cc.contributionCalendar.weeks) for (const day of w.contributionDays) days.set(day.date, day.contributionCount);
  }
  for (const w of recentWeeks) for (const day of w.contributionDays) days.set(day.date, day.contributionCount);

  // streaks over every day we know about
  const dates = [...days.keys()].sort();
  const today = recentWeeks.at(-1).contributionDays.at(-1).date;
  let longest = 0;
  let run = 0;
  let bestDay = { date: dates[0], count: 0 };
  for (let t = Date.parse(dates[0]); t <= Date.parse(today); t += 86400000) {
    const key = new Date(t).toISOString().slice(0, 10);
    const c = days.get(key) || 0;
    run = c > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
    if (c > bestDay.count) bestDay = { date: key, count: c };
  }
  let current = 0;
  let t = Date.parse(today);
  if (!(days.get(today) > 0)) t -= 86400000; // today not over yet
  while ((days.get(new Date(t).toISOString().slice(0, 10)) || 0) > 0) {
    current++;
    t -= 86400000;
  }

  // repositories + languages (private ones only visible with a token that can read them)
  let cursor = null;
  let repoCount = 0;
  let stars = 0;
  const langBytes = new Map();
  do {
    const d = await gql(
      `query($login:String!,$cursor:String){ user(login:$login){
        repositories(first:100, after:$cursor, ownerAffiliations:OWNER, isFork:false){
          totalCount pageInfo{ hasNextPage endCursor }
          nodes{ stargazerCount languages(first:10, orderBy:{field:SIZE, direction:DESC}){ edges{ size node{ name color } } } } } } }`,
      { login: LOGIN, cursor },
    );
    const r = d.user.repositories;
    repoCount = r.totalCount;
    for (const n of r.nodes) {
      stars += n.stargazerCount;
      for (const e of n.languages.edges) {
        if (EXCLUDE_LANGS.includes(e.node.name)) continue;
        const prev = langBytes.get(e.node.name) || { bytes: 0, color: e.node.color || '#8b949e' };
        prev.bytes += e.size;
        langBytes.set(e.node.name, prev);
      }
    }
    cursor = r.pageInfo.hasNextPage ? r.pageInfo.endCursor : null;
  } while (cursor);

  const totalBytes = [...langBytes.values()].reduce((a, b) => a + b.bytes, 0) || 1;
  let langs = [...langBytes.entries()]
    .map(([name, v]) => ({ name, color: v.color, pct: (v.bytes / totalBytes) * 100 }))
    .sort((a, b) => b.pct - a.pct);
  if (langs.length > 6) {
    const rest = langs.slice(5).reduce((a, b) => a + b.pct, 0);
    langs = [...langs.slice(0, 5), { name: 'Other', color: '#8b949e', pct: rest }];
  }

  const created = new Date(u.createdAt);
  const now = new Date();
  let months = (now.getUTCFullYear() - created.getUTCFullYear()) * 12 + (now.getUTCMonth() - created.getUTCMonth());
  if (now.getUTCDate() < created.getUTCDate()) months--;

  return {
    login: LOGIN,
    name: process.env.PROFILE_NAME || u.name || LOGIN,
    thisYear,
    yearTotal,
    pastYear,
    allTime,
    prs,
    current,
    longest,
    bestDay,
    repoCount,
    stars,
    followers: u.followers.totalCount,
    uptime: { years: Math.floor(months / 12), months: months % 12 },
    langs,
    weeks: recentWeeks.map((w) => w.contributionDays),
  };
}

// ---------------------------------------------------------------- helpers

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmt = (n) => Number(n).toLocaleString('en-US');
const plural = (n, w) => `${fmt(n)} ${w}${n === 1 ? '' : 's'}`;
const svg = (w, h, body, label) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">\n<title>${esc(label)}</title>\n${body}\n</svg>\n`;
const uptimeText = ({ years, months }) =>
  [years ? plural(years, 'year') : '', months ? plural(months, 'month') : ''].filter(Boolean).join(', ') || 'just started';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const niceDate = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
};

// ---------------------------------------------------------------- theme 1: terminal

function terminalHero(d) {
  const W = 880;
  const x = 28;
  const lh = 26;
  const cw = 9.03; // ~0.602em at 15px for common monospace fonts
  const script = [
    { cmd: 'whoami', out: [[['', `${d.name} — full-stack developer from Brazil`]]] },
    { cmd: 'cat stack.txt', out: [[['', 'TypeScript · Next.js · Astro · React Native · Swift · Supabase · Cloudflare']]] },
    {
      cmd: 'ls ~/work',
      out: [[['c', 'web-platforms/'], ['', '  '], ['c', 'mobile-apps/'], ['', '  '], ['c', 'macos-utilities/'], ['', '  '], ['c', 'automation-bots/']]],
    },
    {
      cmd: `gh contributions --year ${d.thisYear}`,
      out: [[['y', fmt(d.yearTotal)], ['', ' contributions · '], ['y', `${d.current}`], ['', `-day streak · best ${d.longest} days`]]],
    },
  ];
  let y = 72;
  let t = 0.5;
  const parts = [];
  script.forEach((s, i) => {
    parts.push(`<text x="${x}" y="${y}" class="p" opacity="0">~ $<set attributeName="opacity" to="1" begin="${t.toFixed(2)}s" fill="freeze"/></text>`);
    const vals = Array.from({ length: s.cmd.length + 1 }, (_, k) => (k * cw).toFixed(1));
    vals.push('900');
    const dur = vals.length * 0.055;
    parts.push(
      `<clipPath id="c${i}"><rect x="${x + 36}" y="${y - 19}" height="26" width="0"><animate attributeName="width" values="${vals.join(';')}" dur="${dur.toFixed(2)}s" begin="${t.toFixed(2)}s" fill="freeze" calcMode="discrete"/></rect></clipPath>`,
      `<text x="${x + 36}" y="${y}" class="w" clip-path="url(#c${i})">${esc(s.cmd)}</text>`,
    );
    t += dur + 0.25;
    y += lh;
    for (const line of s.out) {
      const spans = line.map(([cls, txt]) => `<tspan${cls ? ` class="${cls}"` : ''}>${esc(txt)}</tspan>`).join('');
      parts.push(`<text x="${x}" y="${y}" class="o" opacity="0" xml:space="preserve">${spans}<set attributeName="opacity" to="1" begin="${t.toFixed(2)}s" fill="freeze"/></text>`);
      y += lh;
    }
    t += 0.45;
  });
  parts.push(
    `<text x="${x}" y="${y}" class="p" opacity="0">~ $<set attributeName="opacity" to="1" begin="${t.toFixed(2)}s" fill="freeze"/></text>`,
    `<rect x="${x + 36}" y="${y - 15}" width="9" height="18" fill="#39d353" opacity="0"><animate attributeName="opacity" values="1;1;0;0" keyTimes="0;0.5;0.5;1" dur="1.05s" begin="${t.toFixed(2)}s" repeatCount="indefinite"/></rect>`,
  );
  const H = y + 30;
  const body = `<style>
  text{font:15px ${MONO};}
  .p{fill:#39d353;font-weight:700}.w{fill:#e6edf3}.o{fill:#9198a1}.c{fill:#58a6ff;font-weight:700}.y{fill:#e3b341;font-weight:700}
  .bar{font:12px ${SANS};fill:#9198a1}
</style>
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="12" fill="#0d1117" stroke="#30363d"/>
<path d="M1 34 H${W - 1}" stroke="#30363d"/>
<path d="M12.5 1 H${W - 12.5} A11.5 11.5 0 0 1 ${W - 1} 12.5 V33.5 H1 V12.5 A11.5 11.5 0 0 1 12.5 1 Z" fill="#161b22"/>
<circle cx="22" cy="17.5" r="6" fill="#ff5f57"/><circle cx="42" cy="17.5" r="6" fill="#febc2e"/><circle cx="62" cy="17.5" r="6" fill="#28c840"/>
<text x="${W / 2}" y="22" text-anchor="middle" class="bar">${esc(`${d.login}@github: ~`)}</text>
${parts.join('\n')}`;
  return svg(W, H, body, `${d.name} — terminal intro`);
}

function terminalNeofetch(d) {
  const W = 880;
  const art = [
    '  ______________________',
    ' |  __________________  |',
    ' | |                  | |',
    ' | |  >_ hello, world | |',
    ' | |                  | |',
    ' | |  $ ship it       | |',
    ' | |__________________| |',
    ' |______________________|',
    '  \\  ::::::::::::::::::  \\',
    '   \\  ::::::::::::::::::  \\',
    '    \\______________________\\',
  ];
  const top = d.langs.filter((l) => l.name !== 'Other').slice(0, 3).map((l) => l.name).join(' · ') || 'n/a';
  const rows = [
    ['OS', 'macOS · Linux (in the cloud)'],
    ['Uptime', `${uptimeText(d.uptime)} on GitHub`],
    ['Shell', 'zsh · pnpm'],
    ['Pair', 'Claude Code'],
    ['Repos', d.stars ? `${fmt(d.repoCount)} projects · ${plural(d.stars, 'star')}` : `${fmt(d.repoCount)} projects`],
    ['Langs', top],
    [String(d.thisYear), `${fmt(d.yearTotal)} contributions`],
    ['All-time', `${fmt(d.allTime)} contributions`],
    ['Streak', `${plural(d.current, 'day')} (best ${plural(d.longest, 'day')})`],
    ['Best day', `${fmt(d.bestDay.count)} contributions · ${niceDate(d.bestDay.date)}`],
    ['Followers', fmt(d.followers)],
  ];
  const rx = 352;
  let y = 62;
  const lh = 23;
  const out = [];
  out.push(`<text x="${rx}" y="${y}"><tspan class="g b">${esc(d.login)}</tspan><tspan class="w">@</tspan><tspan class="g b">github</tspan></text>`);
  y += lh;
  out.push(`<text x="${rx}" y="${y}" class="w">${'-'.repeat(d.login.length + 7)}</text>`);
  rows.forEach(([k, v], i) => {
    y += lh;
    out.push(
      `<g class="row" style="animation-delay:${(0.15 + i * 0.07).toFixed(2)}s"><text x="${rx}" y="${y}"><tspan class="g b">${esc(k)}</tspan><tspan class="w">: ${esc(v)}</tspan></text></g>`,
    );
  });
  y += lh + 8;
  const palette = ['#0d1117', '#ff7b72', '#3fb950', '#d29922', '#58a6ff', '#bc8cff', '#39c5cf', '#b1bac4', '#6e7681', '#ffa198', '#56d364', '#e3b341', '#79c0ff', '#d2a8ff', '#56d4dd', '#ffffff'];
  palette.forEach((c, i) => out.push(`<rect x="${rx + (i % 8) * 26}" y="${y - 12 + Math.floor(i / 8) * 18}" width="26" height="18" fill="${c}"/>`));
  const H = y + 40;

  // language bar under the art
  const lx = 34;
  const lw = 290;
  let ly = 316;
  let cx = lx;
  const bar = [];
  for (const l of d.langs) {
    const w = (l.pct / 100) * lw;
    bar.push(`<rect x="${cx.toFixed(1)}" y="${ly}" width="${Math.max(w, 1).toFixed(1)}" height="10" fill="${l.color}"/>`);
    cx += w;
  }
  ly += 32;
  const legend = d.langs.slice(0, 6).map((l, i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    return `<text x="${lx + col * 152}" y="${ly + row * 21}" class="s"><tspan fill="${l.color}">■</tspan><tspan class="w"> ${esc(l.name)}</tspan><tspan class="m"> ${l.pct.toFixed(1)}%</tspan></text>`;
  });
  const HH = Math.max(H, ly + 3 * 21 + 10);

  const body = `<style>
  text{font:15px ${MONO};}
  .g{fill:#39d353}.w{fill:#e6edf3}.m{fill:#9198a1}.b{font-weight:700}.s{font-size:13px}
  .art{fill:#39d353;font-size:14px}
  .row{opacity:0;animation:in .35s ease-out forwards}
  @keyframes in{from{opacity:0;transform:translateX(-6px)}to{opacity:1;transform:none}}
</style>
<rect x="0.5" y="0.5" width="${W - 1}" height="${HH - 1}" rx="12" fill="#0d1117" stroke="#30363d"/>
<g class="art">${art.map((l, i) => `<text x="${lx}" y="${62 + i * 21}" class="art" xml:space="preserve">${esc(l)}</text>`).join('')}</g>
<text x="${lx}" y="302" class="s m">languages (all repos)</text>
<clipPath id="lb"><rect x="${lx}" y="316" width="${lw}" height="10" rx="5"/></clipPath>
<g clip-path="url(#lb)">${bar.join('')}</g>
${legend.join('\n')}
${out.join('\n')}`;
  return svg(W, HH, body, `${d.name} — neofetch-style GitHub stats`);
}

// ---------------------------------------------------------------- theme 2: neon

const NEON = ['#ff2bd6', '#00e5ff', '#ffd319', '#9d4dff', '#39ff88', '#ff8a3d'];
const GLOW = (id, sd) =>
  `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${sd}" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`;

function neonBanner(d) {
  const W = 1000;
  const H = 330;
  const hz = 215;
  const vx = W / 2;
  // perspective floor lines that scroll toward the viewer
  const ys = Array.from({ length: 9 }, (_, k) => hz + 2 + Math.pow(k / 8, 2.1) * (H - hz + 20));
  const hLines = ys.slice(0, -1).map((y0, k) => {
    const y1 = ys[k + 1];
    return `<line x1="0" x2="${W}" y1="${y0.toFixed(1)}" y2="${y0.toFixed(1)}"><animate attributeName="y1" values="${y0.toFixed(1)};${y1.toFixed(1)}" dur="1.6s" repeatCount="indefinite"/><animate attributeName="y2" values="${y0.toFixed(1)};${y1.toFixed(1)}" dur="1.6s" repeatCount="indefinite"/></line>`;
  });
  const vLines = Array.from({ length: 23 }, (_, i) => {
    const xb = vx + (i - 11) * 150;
    return `<line x1="${vx}" y1="${hz}" x2="${xb}" y2="${H + 40}"/>`;
  });
  // twinkling stars (deterministic)
  let seed = 7;
  const rnd = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  const stars = Array.from({ length: 46 }, () => {
    const x = rnd() * W;
    const y = rnd() * (hz - 30);
    const r = 0.6 + rnd() * 1.2;
    const dl = (rnd() * 3).toFixed(2);
    return `<circle cx="${x.toFixed(0)}" cy="${y.toFixed(0)}" r="${r.toFixed(1)}" style="animation-delay:${dl}s"/>`;
  });
  // sun stripes
  const stripes = [0, 1, 2, 3, 4, 5].map((i) => {
    const y = hz - 52 + i * 10;
    const h = 1.5 + i * 1.3;
    return `<rect x="0" y="${y}" width="${W}" height="${h.toFixed(1)}" fill="#000"/>`;
  });
  const words = ['web platforms', 'mobile apps', 'macOS utilities', 'automation bots'];
  const cycle = words
    .map((w, i) => `<text x="${vx}" y="${hz + 58}" text-anchor="middle" class="cy" style="animation-delay:${i * 2.5}s">${esc(w)}</text>`)
    .join('');
  const body = `<defs>
  <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#05010f"/><stop offset=".6" stop-color="#1b0638"/><stop offset="1" stop-color="#4a0b5c"/></linearGradient>
  <linearGradient id="sun" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe259"/><stop offset=".45" stop-color="#ff7a59"/><stop offset="1" stop-color="#ff2bd6"/></linearGradient>
  <linearGradient id="title" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".55" stop-color="#ffd6f6"/><stop offset=".56" stop-color="#ff2bd6"/><stop offset="1" stop-color="#9d4dff"/></linearGradient>
  <mask id="sunMask"><rect width="${W}" height="${H}" fill="#fff"/>${stripes.join('')}</mask>
  <clipPath id="floor"><rect x="0" y="${hz}" width="${W}" height="${H - hz}"/></clipPath>
  <clipPath id="frame"><rect width="${W}" height="${H}" rx="18"/></clipPath>
  ${GLOW('g1', 6)}${GLOW('g2', 3)}
</defs>
<style>
  .st{fill:#fff;animation:tw 3s ease-in-out infinite}
  @keyframes tw{0%,100%{opacity:.25}50%{opacity:1}}
  .title{font:900 96px ${SANS};letter-spacing:18px}
  .sub{font:700 15px ${MONO};letter-spacing:6px;fill:#00e5ff}
  .cy{font:700 22px ${MONO};fill:#ff2bd6;opacity:0;animation:cy 10s infinite}
  @keyframes cy{0%{opacity:0;transform:translateY(8px)}3%,22%{opacity:1;transform:none}25%,100%{opacity:0;transform:translateY(-8px)}}
  .sun{animation:pulse 4s ease-in-out infinite}
  @keyframes pulse{0%,100%{opacity:.92}50%{opacity:1}}
</style>
<g clip-path="url(#frame)">
  <rect width="${W}" height="${H}" fill="url(#sky)"/>
  <g class="st">${stars.join('')}</g>
  <g class="sun" filter="url(#g1)"><g mask="url(#sunMask)"><path d="M${vx - 96} ${hz} A96 96 0 0 1 ${vx + 96} ${hz} Z" fill="url(#sun)"/></g></g>
  <rect x="0" y="${hz}" width="${W}" height="${H - hz}" fill="#0a0118"/>
  <g clip-path="url(#floor)" stroke="#ff2bd6" stroke-width="1.4" opacity=".55">${vLines.join('')}${hLines.join('')}</g>
  <line x1="0" x2="${W}" y1="${hz}" y2="${hz}" stroke="#ff2bd6" stroke-width="2.5" filter="url(#g2)"/>
  <text x="${vx + 9}" y="112" text-anchor="middle" class="title" fill="#ff2bd6" opacity=".7" filter="url(#g1)">${esc(d.name.toUpperCase())}</text>
  <text x="${vx + 9}" y="112" text-anchor="middle" class="title" fill="url(#title)">${esc(d.name.toUpperCase())}</text>
  <text x="${vx}" y="${hz + 30}" text-anchor="middle" class="sub" filter="url(#g2)">FULL-STACK DEVELOPER · BRAZIL</text>
  <g filter="url(#g2)">${cycle}</g>
  <rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="17" fill="none" stroke="#ff2bd6" stroke-opacity=".5" stroke-width="2"/>
</g>`;
  return svg(W, H, body, `${d.name} — full-stack developer from Brazil`);
}

function neonFrame(W, H, title) {
  return `<defs>
  <linearGradient id="bd" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff2bd6"/><stop offset="1" stop-color="#00e5ff"/></linearGradient>
  <linearGradient id="num" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#ff2bd6"/><stop offset="1" stop-color="#00e5ff"/></linearGradient>
  ${GLOW('gl', 3)}
</defs>
<rect x="2" y="2" width="${W - 4}" height="${H - 4}" rx="16" fill="#0a0118"/>
<rect x="2" y="2" width="${W - 4}" height="${H - 4}" rx="16" fill="none" stroke="url(#bd)" stroke-width="2" filter="url(#gl)" opacity=".9"/>
<text x="24" y="36" class="h">${esc(title)}</text>`;
}

function neonStats(d) {
  const W = 495;
  const H = 210;
  const cols = [
    [fmt(d.yearTotal), `contributions ${d.thisYear}`],
    [fmt(d.current), 'day streak'],
    [fmt(d.longest), 'longest streak'],
  ];
  const nums = cols
    .map(([n, l], i) => {
      const cx = 24 + i * 156;
      return `<g class="f" style="animation-delay:${i * 0.15}s"><text x="${cx}" y="88" class="n" fill="url(#num)" filter="url(#gl)">${esc(n)}</text><text x="${cx}" y="110" class="l">${esc(l)}</text></g>`;
    })
    .join('');
  const totals = d.weeks.map((w) => w.reduce((a, b) => a + b.contributionCount, 0));
  const max = Math.max(...totals, 1);
  const x0 = 24;
  const x1 = W - 24;
  const yb = 188;
  const ht = 52;
  const pts = totals.map((v, i) => [x0 + (i / (totals.length - 1)) * (x1 - x0), yb - (v / max) * ht]);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const area = `${line} L${x1} ${yb} L${x0} ${yb} Z`;
  const body = `${neonFrame(W, H, '// stats')}
<defs><linearGradient id="ar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff2bd6" stop-opacity=".45"/><stop offset="1" stop-color="#ff2bd6" stop-opacity="0"/></linearGradient></defs>
<style>
  .h{font:700 14px ${MONO};fill:#00e5ff;letter-spacing:2px}
  .n{font:800 34px ${SANS}}
  .l{font:600 11px ${MONO};fill:#c9b8ff;letter-spacing:1px;text-transform:uppercase}
  .s{font:600 11px ${MONO};fill:#8b7fb0}
  .f{opacity:0;animation:up .5s ease-out forwards}
  @keyframes up{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  .ln{stroke-dasharray:1400;stroke-dashoffset:1400;animation:draw 2.2s .3s ease-out forwards}
  @keyframes draw{to{stroke-dashoffset:0}}
</style>
<text x="${W - 24}" y="36" text-anchor="end" class="s">${esc(`${fmt(d.allTime)} all-time · ${fmt(d.repoCount)} repos`)}</text>
${nums}
<path d="${area}" fill="url(#ar)"/>
<path d="${line}" fill="none" stroke="#ff2bd6" stroke-width="2" stroke-linejoin="round" class="ln" filter="url(#gl)"/>
<text x="${x1}" y="${yb + 14}" text-anchor="end" class="s">last 12 months, weekly</text>`;
  return svg(W, H, body, `${d.name} — GitHub stats`);
}

function neonLangs(d) {
  const W = 495;
  const H = 210;
  const x0 = 24;
  const bw = W - 48;
  let cx = x0;
  const segs = d.langs.map((l, i) => {
    const w = (l.pct / 100) * bw;
    const r = `<rect x="${cx.toFixed(1)}" y="58" width="${Math.max(w, 1).toFixed(1)}" height="14" fill="${NEON[i % NEON.length]}"/>`;
    cx += w;
    return r;
  });
  const legend = d.langs
    .map((l, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = x0 + col * 228;
      const y = 112 + row * 30;
      const c = NEON[i % NEON.length];
      return `<g class="f" style="animation-delay:${(i * 0.1).toFixed(1)}s"><circle cx="${x + 6}" cy="${y - 5}" r="5" fill="${c}" filter="url(#gl)"/><text x="${x + 20}" y="${y}" class="t">${esc(l.name)}</text><text x="${x + 208}" y="${y}" text-anchor="end" class="p" fill="${c}">${l.pct.toFixed(1)}%</text></g>`;
    })
    .join('');
  const body = `${neonFrame(W, H, '// languages')}
<style>
  .h{font:700 14px ${MONO};fill:#00e5ff;letter-spacing:2px}
  .t{font:600 15px ${SANS};fill:#efe6ff}
  .p{font:700 14px ${MONO}}
  .f{opacity:0;animation:up .5s ease-out forwards}
  @keyframes up{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  .bar{animation:grow 1.2s ease-out forwards;transform-origin:${x0}px 65px;transform:scaleX(0)}
  @keyframes grow{to{transform:scaleX(1)}}
</style>
<clipPath id="bc"><rect x="${x0}" y="58" width="${bw}" height="14" rx="7"/></clipPath>
<g clip-path="url(#bc)"><g class="bar" filter="url(#gl)">${segs.join('')}</g></g>
${legend}`;
  return svg(W, H, body, `${d.name} — most used languages`);
}

// ---------------------------------------------------------------- theme 3: minimal (light + dark)

const MIN = {
  light: { fg: '#1f2328', mute: '#59636e', line: '#d1d9e0', heat: ['#ebedf0', '#c8ccd1', '#9198a1', '#59636e', '#1f2328'], bar: ['#1f2328', '#454c54', '#6b737c', '#9198a1', '#b7bdc4', '#d1d9e0'] },
  dark: { fg: '#f0f6fc', mute: '#9198a1', line: '#3d444d', heat: ['#1c2128', '#3d444d', '#656c76', '#9198a1', '#f0f6fc'], bar: ['#f0f6fc', '#c9d1d9', '#9198a1', '#6e7681', '#4d555e', '#3d444d'] },
};

function minimalHeader(d, mode) {
  const c = MIN[mode];
  const W = 880;
  const H = 190;
  const body = `<style>
  .n{font:700 64px ${SANS};letter-spacing:-2.5px;fill:${c.fg}}
  .dot{fill:${c.mute}}
  .t{font:400 19px ${SANS};fill:${c.mute}}
  .k{font:600 12px ${MONO};fill:${c.mute};letter-spacing:2px}
  .f{opacity:0;animation:up .8s cubic-bezier(.2,.7,.2,1) forwards}
  @keyframes up{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
  .r{stroke-dasharray:${W};stroke-dashoffset:${W};animation:draw 1.4s .2s cubic-bezier(.6,0,.2,1) forwards}
  @keyframes draw{to{stroke-dashoffset:0}}
  .cur{animation:blink 1.1s steps(1) infinite}
  @keyframes blink{50%{opacity:0}}
</style>
<text x="2" y="22" class="k f">${esc(`@${d.login} — BRAZIL`)}</text>
<text x="0" y="92" class="n f" style="animation-delay:.1s">${esc(d.name)}<tspan class="dot">.</tspan></text>
<line x1="2" x2="${W - 2}" y1="116" y2="116" stroke="${c.line}" class="r"/>
<text x="2" y="150" class="t f" style="animation-delay:.35s">Full-stack developer. I build web platforms, mobile apps and small macOS tools —</text>
<text x="2" y="176" class="t f" style="animation-delay:.45s">and automate whatever can be automated.</text>`;
  return svg(W, H, body, `${d.name} — full-stack developer from Brazil`);
}

function minimalReport(d, mode) {
  const c = MIN[mode];
  const W = 880;
  const figs = [
    [fmt(d.yearTotal), `contributions in ${d.thisYear}`],
    [fmt(d.allTime), 'all-time'],
    [fmt(d.longest), 'day longest streak'],
    [fmt(d.repoCount), 'repositories'],
  ];
  const fw = W / 4;
  const figures = figs
    .map(
      ([n, l], i) =>
        `<g class="f" style="animation-delay:${(i * 0.08).toFixed(2)}s"><text x="${i * fw + (i ? 20 : 2)}" y="96" class="num">${esc(n)}</text><text x="${i * fw + (i ? 20 : 2)}" y="120" class="lab">${esc(l)}</text></g>` +
        (i ? `<line x1="${i * fw}" x2="${i * fw}" y1="60" y2="124" stroke="${c.line}"/>` : ''),
    )
    .join('');

  // heatmap (rolling 12 months)
  const nz = d.weeks.flat().map((x) => x.contributionCount).filter((x) => x > 0).sort((a, b) => a - b);
  const q = (p) => nz[Math.min(nz.length - 1, Math.floor(p * nz.length))] || 1;
  const th = [q(0.25), q(0.5), q(0.75)];
  const lvl = (n) => (n <= 0 ? 0 : n <= th[0] ? 1 : n <= th[1] ? 2 : n <= th[2] ? 3 : 4);
  const cell = 11;
  const gap = 3;
  const step = cell + gap;
  const hx = W - 2 - d.weeks.length * step + gap;
  const hy = 180;
  const cells = [];
  const months = [];
  let lastMonth = -1;
  d.weeks.forEach((week, wi) => {
    const first = new Date(`${week[0].date}T00:00:00Z`);
    const m = first.getUTCMonth();
    if (m !== lastMonth && first.getUTCDate() <= 7 && wi < d.weeks.length - 1) {
      months.push(`<text x="${hx + wi * step}" y="${hy - 10}" class="lab">${MONTHS[m]}</text>`);
      lastMonth = m;
    } else if (lastMonth === -1) lastMonth = m;
    week.forEach((day) => {
      const dow = new Date(`${day.date}T00:00:00Z`).getUTCDay();
      cells.push(`<rect x="${hx + wi * step}" y="${hy + dow * step}" width="${cell}" height="${cell}" rx="2" fill="${c.heat[lvl(day.contributionCount)]}"/>`);
    });
  });
  const legendX = W - 2 - 36 - (5 * step - gap);
  const ly = hy + 7 * step + 16;
  const legend = c.heat.map((col, i) => `<rect x="${legendX + i * step}" y="${ly - 10}" width="${cell}" height="${cell}" rx="2" fill="${col}"/>`).join('');

  // language bar
  const by = ly + 40;
  let cx = 2;
  const bw = W - 4;
  const segs = [];
  const labels = [];
  d.langs.forEach((l, i) => {
    const w = (l.pct / 100) * bw;
    segs.push(`<rect x="${cx.toFixed(1)}" y="${by}" width="${Math.max(w - 2, 1).toFixed(1)}" height="6" fill="${c.bar[i % c.bar.length]}"/>`);
    cx += w;
  });
  let tx = 2;
  d.langs.forEach((l, i) => {
    const txt = `${l.name} ${l.pct.toFixed(0)}%`;
    labels.push(`<text x="${tx}" y="${by + 30}" class="lab"><tspan fill="${c.bar[i % c.bar.length]}">●</tspan> ${esc(txt)}</text>`);
    tx += txt.length * 7.4 + 34;
  });
  const H = by + 44;

  const body = `<style>
  .k{font:600 12px ${MONO};fill:${c.mute};letter-spacing:2px}
  .num{font:400 44px ${SERIF};fill:${c.fg};letter-spacing:-1px}
  .lab{font:400 13px ${SANS};fill:${c.mute}}
  .f{opacity:0;animation:up .7s cubic-bezier(.2,.7,.2,1) forwards}
  @keyframes up{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  .hm{opacity:0;animation:fade 1s .4s forwards}
  @keyframes fade{to{opacity:1}}
</style>
<text x="2" y="22" class="k">${esc(`ANNUAL REPORT — ${d.thisYear}`)}</text>
<text x="${W - 2}" y="22" text-anchor="end" class="k">${esc(`STREAK · ${d.current} DAY${d.current === 1 ? '' : 'S'}`)}</text>
<line x1="2" x2="${W - 2}" y1="36" y2="36" stroke="${c.fg}"/>
${figures}
<line x1="2" x2="${W - 2}" y1="140" y2="140" stroke="${c.line}"/>
<g class="hm">${months.join('')}${cells.join('')}</g>
<text x="2" y="${ly}" class="lab">${esc(`${fmt(d.pastYear)} contributions in the last 12 months`)}</text>
<text x="${legendX - 8}" y="${ly}" text-anchor="end" class="lab">less</text>${legend}<text x="${legendX + 5 * step + 4}" y="${ly}" class="lab">more</text>
${segs.join('')}
${labels.join('')}`;
  return svg(W, H, body, `${d.name} — ${d.thisYear} GitHub activity`);
}

// ---------------------------------------------------------------- main

const data = await fetchData();
await mkdir(OUT, { recursive: true });
const files = {
  'terminal-hero.svg': terminalHero(data),
  'terminal-neofetch.svg': terminalNeofetch(data),
  'neon-banner.svg': neonBanner(data),
  'neon-stats.svg': neonStats(data),
  'neon-langs.svg': neonLangs(data),
  'minimal-header-light.svg': minimalHeader(data, 'light'),
  'minimal-header-dark.svg': minimalHeader(data, 'dark'),
  'minimal-report-light.svg': minimalReport(data, 'light'),
  'minimal-report-dark.svg': minimalReport(data, 'dark'),
};
for (const [name, content] of Object.entries(files)) await writeFile(join(OUT, name), content);
console.log(
  `wrote ${Object.keys(files).length} cards to ${OUT}/ — ${data.yearTotal} contributions in ${data.thisYear}, ` +
    `${data.allTime} all-time, streak ${data.current} (best ${data.longest}), langs: ${data.langs.map((l) => `${l.name} ${l.pct.toFixed(1)}%`).join(', ')}`,
);
