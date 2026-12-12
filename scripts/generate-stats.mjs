#!/usr/bin/env node
// Builds profile stat cards (SVG) from the GitHub GraphQL API.
// Usage: GITHUB_TOKEN=... node scripts/generate-stats.mjs [outDir]
//        node scripts/generate-stats.mjs dist --sample sample.json   (render from a saved {user, calendars} file)
// Env:   PROFILE_LOGIN (default anant-x), EXCLUDE_LANGUAGES="HTML,CSS" to drop generated/vendored languages.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://api.github.com/graphql";

const USER_QUERY = `query($login: String!, $after: String) {
  user(login: $login) {
    createdAt
    followers { totalCount }
    pullRequests { totalCount }
    issues { totalCount }
    repositoriesContributedTo(contributionTypes: [COMMIT, PULL_REQUEST, ISSUE], includeUserRepositories: false) { totalCount }
    repositories(ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC, first: 100, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        stargazerCount
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name color } } }
      }
    }
    contributionsCollection {
      totalCommitContributions
      contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
    }
  }
}`;

/* ------------------------------------------------------------------ fetching */

async function graphql(token, query, variables, { attempts = 4, fetchImpl = fetch } = {}) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchImpl(API, {
        method: "POST",
        headers: { Authorization: `bearer ${token}`, "Content-Type": "application/json", "User-Agent": "profile-stats" },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(20000),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && !json.errors) return json.data;
      lastError = new Error(`GraphQL ${res.status}: ${JSON.stringify(json.errors || json).slice(0, 400)}`);
      // 4xx other than rate limiting will not get better on retry.
      if (res.status >= 400 && res.status < 500 && res.status !== 403 && res.status !== 429) break;
    } catch (e) {
      lastError = e;
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
  }
  throw lastError;
}

async function fetchProfile(login, token) {
  let after = null, user;
  const nodes = [];
  do {
    const data = await graphql(token, USER_QUERY, { login, after });
    if (!data.user) throw new Error(`No GitHub user named ${login}`);
    user ??= data.user;
    nodes.push(...data.user.repositories.nodes);
    const page = data.user.repositories.pageInfo;
    after = page.hasNextPage ? page.endCursor : null;
  } while (after);
  user.repositories.nodes = nodes;

  // contributionsCollection spans at most one year, so fetch each calendar year
  // separately: streaks are then all-time and can cross the rolling-year window.
  const first = new Date(user.createdAt).getUTCFullYear(), now = new Date().getUTCFullYear();
  const years = [];
  for (let y = first; y <= now; y++)
    years.push(`y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") { contributionCalendar { weeks { contributionDays { date contributionCount } } } }`);
  const cal = await graphql(token, `query($login: String!) { user(login: $login) { ${years.join("\n")} } }`, { login });
  const calendars = Object.values(cal.user).map((c) => c.contributionCalendar);
  return { user, calendars };
}

/* ------------------------------------------------------------------ pure logic */

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function fmt(n) {
  if (!Number.isFinite(n)) return "0";
  for (const [size, suffix] of [[1e6, "M"], [1e3, "k"]]) {
    if (Math.abs(n) >= size) {
      const v = n / size;
      // Truncate rather than round so 999,999 never shows as "1000k".
      const s = v >= 100 ? String(Math.floor(v)) : (Math.floor(v * 10) / 10).toFixed(1).replace(/\.0$/, "");
      return s + suffix;
    }
  }
  return String(Math.round(n));
}

/** Merge calendars into one sorted, de-duplicated list of {date, contributionCount}. */
export function mergeDays(calendars) {
  const byDate = new Map();
  for (const c of calendars) for (const w of c?.weeks ?? []) for (const d of w.contributionDays) byDate.set(d.date, d.contributionCount);
  return [...byDate.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, contributionCount]) => ({ date, contributionCount }));
}

/** Streaks over consecutive calendar days. A quiet final day ("today") does not break the current streak. */
export function streaks(days) {
  let longest = 0, run = 0, prev = null;
  for (const d of days) {
    const contiguous = prev !== null && Date.parse(d.date) - Date.parse(prev) === 86400000;
    run = d.contributionCount > 0 ? (contiguous ? run + 1 : 1) : 0;
    longest = Math.max(longest, run);
    prev = d.date;
  }
  let current = 0, i = days.length - 1;
  if (i >= 0 && days[i].contributionCount === 0) i--;
  for (; i >= 0 && days[i].contributionCount > 0; i--) {
    if (i < days.length - 1 && current > 0 && Date.parse(days[i + 1].date) - Date.parse(days[i].date) !== 86400000) break;
    current++;
  }
  return { current, longest };
}

export function aggregateLanguages(repos, exclude = []) {
  const skip = new Set(exclude.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const totals = new Map();
  for (const r of repos)
    for (const e of r.languages?.edges ?? []) {
      if (skip.has(e.node.name.toLowerCase())) continue;
      const cur = totals.get(e.node.name) || { size: 0, color: e.node.color || "#8ab9ed" };
      cur.size += e.size;
      totals.set(e.node.name, cur);
    }
  const sum = [...totals.values()].reduce((a, l) => a + l.size, 0);
  return { sum, top: [...totals.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 6) };
}

export function pickStats({ user, calendars }, now = new Date()) {
  const cc = user.contributionsCollection;
  const yearDays = cc.contributionCalendar.weeks.flatMap((w) => w.contributionDays);
  // Per-year calendars run to 31 December; days after the rolling calendar's last
  // day ("today" in the owner's timezone) are in the future and must not reset streaks.
  const lastDay = yearDays.at(-1)?.date;
  const allDays = mergeDays(calendars?.length ? calendars : [cc.contributionCalendar]).filter((d) => !lastDay || d.date <= lastDay);
  const { current, longest } = streaks(allDays);
  const stars = user.repositories.nodes.reduce((a, r) => a + r.stargazerCount, 0);
  const years = Math.floor((now - new Date(user.createdAt)) / (365.25 * 86400000));
  // Priority order; zero values are skipped so the card never shows empty stats.
  // The tail entries are positive for any active account, so 8 cells usually fill.
  return [
    ["Contributions · last year", cc.contributionCalendar.totalContributions],
    ["Commits · last year", cc.totalCommitContributions],
    ["Current streak", current, "d"],
    ["Longest streak", longest, "d"],
    ["Public repos", user.repositories.totalCount],
    ["Stars earned", stars],
    ["Followers", user.followers.totalCount],
    ["Pull requests", user.pullRequests.totalCount],
    ["Repos contributed to", user.repositoriesContributedTo?.totalCount ?? 0],
    ["Issues opened", user.issues?.totalCount ?? 0],
    ["Active days · last year", yearDays.filter((d) => d.contributionCount > 0).length],
    ["Best day · contributions", Math.max(0, ...yearDays.map((d) => d.contributionCount))],
    ["Years on GitHub", years, "+"],
  ]
    .filter(([, v]) => Number.isFinite(v) && v > 0)
    .slice(0, 8)
    .map(([label, v, unit = ""]) => [label, fmt(v) + unit]);
}

/* ------------------------------------------------------------------ rendering */

const FONT = "system-ui, -apple-system, Segoe UI, sans-serif";
const MONO = "ui-monospace, Menlo, Consolas, monospace";
const W = 440, H = 336;

// Animations only ever delay *showing* content (fill-mode: backwards): renderers
// without CSS animation support still draw everything at full opacity.
function frame(label, summary, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="t d">
<title id="t">${esc(label)}</title><desc id="d">${esc(summary)}</desc>
<style>
  @keyframes rise { from { opacity: 0; transform: translateY(6px) } }
  @keyframes grow { from { transform: scaleX(0) } }
  .in { animation: rise .6s ease-out backwards }
  .bar { transform-box: fill-box; transform-origin: left; animation: grow 1s ease-out backwards }
  @media (prefers-reduced-motion: reduce) { .in, .bar { animation: none } }
</style>
<defs>
  <linearGradient id="bg" x2="1" y2="1"><stop stop-color="#08111e"/><stop offset="1" stop-color="#151228"/></linearGradient>
  <linearGradient id="ln"><stop stop-color="#56f0c9"/><stop offset="1" stop-color="#b1a0ff"/></linearGradient>
  <linearGradient id="up" x1="0" y1="1" x2="0" y2="0"><stop stop-color="#56f0c9"/><stop offset="1" stop-color="#b1a0ff"/></linearGradient>
</defs>
<rect x=".75" y=".75" width="${W - 1.5}" height="${H - 1.5}" rx="16" fill="url(#bg)" stroke="#596781" stroke-width="1.5"/>
<circle cx="26" cy="27" r="3.5" fill="#56f0c9"/>
<text x="38" y="31.5" fill="#a6f3df" font-family="${MONO}" font-size="12" letter-spacing="2">${esc(label.toUpperCase())}</text>
<path d="M22 46h${W - 44}" stroke="#617694" stroke-opacity=".48"/><path d="M22 46h52" stroke="url(#ln)" stroke-width="2.5"/>
${body}
</svg>
`;
}

export function statsCard(profile, now = new Date()) {
  const items = pickStats(profile, now);
  const cells = items.map(([k, v], i) => {
    const x = 22 + (i % 2) * 198, y = 64 + Math.floor(i / 2) * 50;
    return `<g class="in" style="animation-delay:${(0.08 * i).toFixed(2)}s">
  <text x="${x}" y="${y + 24}" fill="#f3f8ff" font-family="${FONT}" font-weight="750" font-size="24" letter-spacing="-.5">${esc(v)}</text>
  <text x="${x}" y="${y + 41}" fill="#a0b3c9" font-family="${MONO}" font-size="11" letter-spacing=".6">${esc(k)}</text>
</g>`;
  });
  const weekly = profile.user.contributionsCollection.contributionCalendar.weeks.slice(-52)
    .map((w) => w.contributionDays.reduce((a, d) => a + d.contributionCount, 0));
  const max = Math.max(1, ...weekly), base = 306, bh = 34, step = (W - 44) / Math.max(1, weekly.length), bw = Math.max(2, step - 2.2);
  const bars = weekly.map((v, i) => {
    const h = v > 0 ? Math.max(4, Math.sqrt(v / max) * bh) : 2;
    return `<rect class="in" style="animation-delay:${(0.4 + i * 0.012).toFixed(3)}s" x="${(22 + i * step).toFixed(1)}" y="${(base - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="1.2" fill="${v > 0 ? "url(#up)" : "#24324b"}"/>`;
  });
  const summary = items.map(([k, v]) => `${k}: ${v}`).join("; ") || "No public activity yet";
  return frame("Activity / GitHub stats", summary, `${cells.join("\n")}
${bars.join("")}
<text x="${W - 22}" y="${base + 18}" text-anchor="end" fill="#7d8ca3" font-family="${MONO}" font-size="10" letter-spacing="1">WEEKLY · LAST 12 MONTHS</text>`);
}

export function langCard(repos, exclude = []) {
  const { sum, top } = aggregateLanguages(repos, exclude);
  if (!top.length || sum <= 0)
    return frame("Languages / by code size", "No language data yet",
      `<text x="${W / 2}" y="${H / 2 + 10}" text-anchor="middle" fill="#a0b3c9" font-family="${MONO}" font-size="13">No public code to measure yet</text>`);
  const barW = W - 44;
  let x = 22;
  const segs = top.map(([, l]) => {
    const w = (l.size / sum) * barW;
    const s = `<rect x="${x.toFixed(1)}" y="66" width="${w.toFixed(1)}" height="10" fill="${esc(l.color)}"/>`;
    x += w;
    return s;
  });
  const rows = top.map(([name, l], i) => {
    const y = 108 + i * 34;
    const label = name.length > 18 ? name.slice(0, 17) + "…" : name;
    return `<g class="in" style="animation-delay:${(0.1 * i).toFixed(1)}s">
  <circle cx="28" cy="${y - 4}" r="5" fill="${esc(l.color)}"/>
  <text x="42" y="${y}" fill="#e1e8ff" font-family="${FONT}" font-size="14" font-weight="650">${esc(label)}</text>
  <rect x="200" y="${y - 9}" width="170" height="6" rx="3" fill="#1b2740"/>
  <rect class="bar" style="animation-delay:${(0.1 * i + 0.2).toFixed(1)}s" x="200" y="${y - 9}" width="${((l.size / top[0][1].size) * 170).toFixed(1)}" height="6" rx="3" fill="${esc(l.color)}"/>
  <text x="${W - 22}" y="${y}" text-anchor="end" fill="#a0b3c9" font-family="${MONO}" font-size="12">${((l.size / sum) * 100).toFixed(1)}%</text>
</g>`;
  });
  const summary = top.map(([n, l]) => `${n} ${((l.size / sum) * 100).toFixed(1)}%`).join(", ");
  return frame("Languages / by code size", summary,
    `<clipPath id="pill"><rect x="22" y="66" width="${barW}" height="10" rx="5"/></clipPath><g clip-path="url(#pill)">${segs.join("")}</g>\n${rows.join("\n")}`);
}

/* ------------------------------------------------------------------ main */

async function main(argv) {
  const sampleIdx = argv.indexOf("--sample");
  const outDir = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--sample") || "dist";
  const login = process.env.PROFILE_LOGIN || "anant-x";
  let profile;
  if (sampleIdx > -1) profile = JSON.parse(await readFile(argv[sampleIdx + 1], "utf8"));
  else {
    if (!process.env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set");
    profile = await fetchProfile(login, process.env.GITHUB_TOKEN);
  }
  const exclude = (process.env.EXCLUDE_LANGUAGES || "").split(",");
  const outputs = { "stats.svg": statsCard(profile), "languages.svg": langCard(profile.user.repositories.nodes, exclude) };
  for (const [name, svg] of Object.entries(outputs))
    if (!svg.startsWith("<svg") || /NaN|undefined|Infinity/.test(svg)) throw new Error(`Refusing to publish a broken ${name}`);
  await mkdir(outDir, { recursive: true });
  for (const [name, svg] of Object.entries(outputs)) await writeFile(join(outDir, name), svg);
  console.log(`Wrote ${Object.keys(outputs).join(", ")} to ${outDir}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message || e); process.exit(1); });
}
