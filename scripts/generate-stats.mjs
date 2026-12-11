#!/usr/bin/env node
// Builds profile stat cards (SVG) from the GitHub GraphQL API.
// Usage: GITHUB_TOKEN=... node scripts/generate-stats.mjs [outDir]
//        node scripts/generate-stats.mjs dist --sample sample.json   (render from a saved response)
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const LOGIN = process.env.PROFILE_LOGIN || "anant-x";
const outDir = process.argv[2] || "dist";
const sampleIdx = process.argv.indexOf("--sample");

const QUERY = `query($login: String!) {
  user(login: $login) {
    createdAt
    followers { totalCount }
    pullRequests { totalCount }
    repositories(ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC, first: 100) {
      totalCount
      nodes {
        stargazerCount
        forkCount
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
          edges { size node { name color } }
        }
      }
    }
    contributionsCollection {
      totalCommitContributions
      restrictedContributionsCount
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date contributionCount } }
      }
    }
  }
}`;

async function fetchUser() {
  if (sampleIdx > -1) return JSON.parse(await readFile(process.argv[sampleIdx + 1], "utf8")).data.user;
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { Authorization: `bearer ${token}`, "Content-Type": "application/json", "User-Agent": "profile-stats" },
    body: JSON.stringify({ query: QUERY, variables: { login: LOGIN } }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(JSON.stringify(json.errors || json));
  return json.data.user;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, "") + "k" : String(n));

function streaks(days) {
  const today = new Date().toISOString().slice(0, 10);
  let longest = 0, run = 0;
  for (const d of days) {
    run = d.contributionCount > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  // Current streak: count back from the latest day; a quiet "today" doesn't break it yet.
  let current = 0;
  let i = days.length - 1;
  if (i >= 0 && days[i].date >= today && days[i].contributionCount === 0) i--;
  for (; i >= 0 && days[i].contributionCount > 0; i--) current++;
  return { current, longest };
}

const FONT = "system-ui, -apple-system, Segoe UI, sans-serif";
const MONO = "ui-monospace, Menlo, Consolas, monospace";

function frame(w, h, label, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">
<style>
  @keyframes rise { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: none } }
  @keyframes grow { from { transform: scaleX(0) } to { transform: scaleX(1) } }
  .in { opacity: 0; animation: rise .6s ease-out forwards }
  .bar { transform-box: fill-box; transform-origin: left; animation: grow 1s ease-out forwards; transform: scaleX(0) }
  @media (prefers-reduced-motion: reduce) { .in, .bar { animation: none; opacity: 1; transform: none } }
</style>
<defs>
  <linearGradient id="bg" x2="1" y2="1"><stop stop-color="#08111e"/><stop offset="1" stop-color="#151228"/></linearGradient>
  <linearGradient id="ln"><stop stop-color="#56f0c9"/><stop offset="1" stop-color="#b1a0ff"/></linearGradient>
</defs>
<rect x=".75" y=".75" width="${w - 1.5}" height="${h - 1.5}" rx="16" fill="url(#bg)" stroke="#596781" stroke-width="1.5"/>
<circle cx="26" cy="27" r="3.5" fill="#56f0c9"/>
<text x="38" y="31.5" fill="#a6f3df" font-family="${MONO}" font-size="12" letter-spacing="2">${esc(label.toUpperCase())}</text>
<path d="M22 46h${w - 44}" stroke="#617694" stroke-opacity=".48"/><path d="M22 46h52" stroke="url(#ln)" stroke-width="2.5"/>
${body}
</svg>
`;
}

function statsCard(u) {
  const repos = u.repositories.nodes;
  const stars = repos.reduce((a, r) => a + r.stargazerCount, 0);
  const cc = u.contributionsCollection;
  const days = cc.contributionCalendar.weeks.flatMap((w) => w.contributionDays);
  const { current, longest } = streaks(days);
  const items = [
    ["Contributions · last year", cc.contributionCalendar.totalContributions],
    ["Commits · last year", cc.totalCommitContributions + cc.restrictedContributionsCount],
    ["Current streak", `${current}d`],
    ["Longest streak", `${longest}d`],
    ["Public repos", u.repositories.totalCount],
    ["Pull requests", u.pullRequests.totalCount],
    ["Stars earned", stars],
    ["Followers", u.followers.totalCount],
  ];
  const W = 440, colW = 198;
  const cells = items.map(([k, v], i) => {
    const x = 22 + (i % 2) * colW, y = 64 + Math.floor(i / 2) * 50;
    const val = typeof v === "number" ? fmt(v) : v;
    return `<g class="in" style="animation-delay:${0.08 * i}s">
  <text x="${x}" y="${y + 24}" fill="#f3f8ff" font-family="${FONT}" font-weight="750" font-size="24" letter-spacing="-.5">${esc(val)}</text>
  <text x="${x}" y="${y + 41}" fill="#a0b3c9" font-family="${MONO}" font-size="11" letter-spacing=".6">${esc(k)}</text>
</g>`;
  });
  // Mini contribution sparkline for the last 26 weeks.
  const weekly = cc.contributionCalendar.weeks.slice(-26).map((w) => w.contributionDays.reduce((a, d) => a + d.contributionCount, 0));
  const max = Math.max(1, ...weekly), sx = 22, sy = 306, sw = W - 44, sh = 28;
  const pts = weekly.map((v, i) => `${(sx + (i * sw) / Math.max(1, weekly.length - 1)).toFixed(1)},${(sy - (v / max) * sh).toFixed(1)}`);
  const spark = weekly.length > 1
    ? `<path d="M${sx},${sy} L${pts.join(" L")} L${sx + sw},${sy} Z" fill="#56f0c9" fill-opacity=".1"/><polyline points="${pts.join(" ")}" fill="none" stroke="url(#ln)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
<text x="${W - 22}" y="${sy + 16}" text-anchor="end" fill="#7d8ca3" font-family="${MONO}" font-size="10" letter-spacing="1">LAST 26 WEEKS</text>`
    : "";
  return frame(W, 336, "Activity / GitHub stats", cells.join("\n") + "\n" + spark);
}

function langCard(u) {
  const totals = new Map();
  for (const r of u.repositories.nodes)
    for (const e of r.languages.edges) {
      const cur = totals.get(e.node.name) || { size: 0, color: e.node.color || "#8ab9ed" };
      cur.size += e.size;
      totals.set(e.node.name, cur);
    }
  const sum = [...totals.values()].reduce((a, l) => a + l.size, 0) || 1;
  const top = [...totals.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 6);
  const W = 440, barW = W - 44;
  let x = 22;
  const segs = top.map(([, l]) => {
    const w = (l.size / sum) * barW;
    const s = `<rect x="${x.toFixed(1)}" y="66" width="${Math.max(w, 0).toFixed(1)}" height="10" fill="${l.color}"/>`;
    x += w;
    return s;
  });
  const rows = top.map(([name, l], i) => {
    const pct = ((l.size / sum) * 100).toFixed(1);
    const y = 108 + i * 34;
    const bw = (l.size / top[0][1].size) * 170;
    return `<g class="in" style="animation-delay:${0.1 * i}s">
  <circle cx="28" cy="${y - 4}" r="5" fill="${l.color}"/>
  <text x="42" y="${y}" fill="#e1e8ff" font-family="${FONT}" font-size="14" font-weight="650">${esc(name)}</text>
  <rect x="200" y="${y - 9}" width="170" height="6" rx="3" fill="#1b2740"/>
  <rect class="bar" style="animation-delay:${0.1 * i + 0.2}s" x="200" y="${y - 9}" width="${bw.toFixed(1)}" height="6" rx="3" fill="${l.color}"/>
  <text x="${W - 22}" y="${y}" text-anchor="end" fill="#a0b3c9" font-family="${MONO}" font-size="12">${pct}%</text>
</g>`;
  });
  return frame(W, 336, "Languages / by code size",
    `<clipPath id="pill"><rect x="22" y="66" width="${barW}" height="10" rx="5"/></clipPath><g clip-path="url(#pill)">${segs.join("")}</g>\n${rows.join("\n")}`);
}

const user = await fetchUser();
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "stats.svg"), statsCard(user));
await writeFile(join(outDir, "languages.svg"), langCard(user));
console.log(`Wrote stats.svg and languages.svg to ${outDir}`);
