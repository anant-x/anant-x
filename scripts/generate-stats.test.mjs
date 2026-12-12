import test from "node:test";
import assert from "node:assert/strict";
import { fmt, streaks, mergeDays, pickStats, statsCard, langCard, aggregateLanguages, esc } from "./generate-stats.mjs";

const day = (date, n) => ({ date, contributionCount: n });
const cal = (days) => ({ weeks: [{ contributionDays: days }] });

function profile({ days = [day("2026-12-10", 1)], stars = 0, followers = 0, repos = [], createdAt = "2023-01-01T00:00:00Z", calendars } = {}) {
  return {
    user: {
      createdAt,
      followers: { totalCount: followers },
      pullRequests: { totalCount: 0 },
      issues: { totalCount: 0 },
      repositoriesContributedTo: { totalCount: 0 },
      repositories: { totalCount: repos.length, nodes: repos.length ? repos : [{ stargazerCount: stars, languages: { edges: [] } }] },
      contributionsCollection: {
        totalCommitContributions: days.reduce((a, d) => a + d.contributionCount, 0),
        contributionCalendar: { totalContributions: days.reduce((a, d) => a + d.contributionCount, 0), weeks: [{ contributionDays: days }] },
      },
    },
    calendars: calendars ?? [cal(days)],
  };
}

test("fmt never rounds up into the next unit", () => {
  assert.equal(fmt(999), "999");
  assert.equal(fmt(1000), "1k");
  assert.equal(fmt(1050), "1k");
  assert.equal(fmt(1099), "1k");
  assert.equal(fmt(1100), "1.1k");
  assert.equal(fmt(999_999), "999k");
  assert.equal(fmt(1_500_000), "1.5M");
  assert.equal(fmt(NaN), "0");
});

test("a quiet today does not break the current streak, a quiet yesterday does", () => {
  assert.deepEqual(streaks([day("2026-12-09", 1), day("2026-12-10", 2), day("2026-12-11", 0)]), { current: 2, longest: 2 });
  assert.deepEqual(streaks([day("2026-12-09", 1), day("2026-12-10", 0), day("2026-12-11", 0)]), { current: 0, longest: 1 });
  assert.deepEqual(streaks([]), { current: 0, longest: 0 });
});

test("streaks cross year boundaries once calendars are merged", () => {
  const days = mergeDays([cal([day("2025-12-30", 1), day("2025-12-31", 1)]), cal([day("2026-01-01", 1), day("2026-01-02", 1)])]);
  assert.deepEqual(streaks(days), { current: 4, longest: 4 });
});

test("overlapping calendars are de-duplicated and gaps reset streaks", () => {
  const days = mergeDays([cal([day("2026-01-01", 1), day("2026-01-02", 1)]), cal([day("2026-01-02", 1), day("2026-01-05", 1)])]);
  assert.equal(days.length, 3);
  assert.equal(streaks(days).longest, 2);
});

test("zero-value stats are dropped, never shown", () => {
  const labels = pickStats(profile({ stars: 0, followers: 0 }), new Date("2026-12-12")).map(([k]) => k);
  assert.ok(!labels.includes("Stars earned"));
  assert.ok(!labels.includes("Followers"));
  assert.ok(labels.includes("Years on GitHub"));
  assert.ok(pickStats(profile({ followers: 3 })).some(([k, v]) => k === "Followers" && v === "3"));
});

test("an account younger than a year does not claim 1+ years", () => {
  const stats = pickStats(profile({ createdAt: "2026-06-01T00:00:00Z" }), new Date("2026-12-12"));
  assert.ok(!stats.some(([k]) => k === "Years on GitHub"));
});

test("a brand-new account renders without NaN, undefined or a crash", () => {
  const empty = profile({ days: [], calendars: [] });
  const svg = statsCard(empty, new Date("2026-12-12"));
  assert.ok(svg.startsWith("<svg"));
  assert.doesNotMatch(svg, /NaN|undefined|Infinity/);
  const lang = langCard([]);
  assert.match(lang, /No public code to measure yet/);
  assert.doesNotMatch(lang, /NaN|undefined/);
});

test("languages can be excluded and long names are truncated", () => {
  const repos = [{ stargazerCount: 0, languages: { edges: [
    { size: 900, node: { name: "HTML", color: "#e34c26" } },
    { size: 100, node: { name: "A Very Long Language Name", color: null } },
  ] } }];
  const { top } = aggregateLanguages(repos, ["html"]);
  assert.deepEqual(top.map(([n]) => n), ["A Very Long Language Name"]);
  const svg = langCard(repos, ["HTML"]);
  assert.match(svg, /A Very Long Langu…/);
  assert.match(svg, /#8ab9ed/, "a missing language colour falls back");
});

test("text is escaped in the SVG", () => {
  assert.equal(esc(`<a href="x">'&`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
});

test("future days in the current-year calendar do not reset the current streak", () => {
  const past = [day("2026-12-10", 2), day("2026-12-11", 1), day("2026-12-12", 3)];
  const thisYear = cal([...past, day("2026-12-13", 0), day("2026-12-14", 0), day("2026-12-31", 0)]);
  const stats = pickStats(profile({ days: past, calendars: [thisYear] }), new Date("2026-12-12"));
  assert.ok(stats.some(([k, v]) => k === "Current streak" && v === "3d"), JSON.stringify(stats));
});
