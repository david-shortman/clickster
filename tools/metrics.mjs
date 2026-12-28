#!/usr/bin/env node
// Print the public store numbers used by PLAN.md. Reads store pages only; the
// extension itself collects nothing. Usage: node tools/metrics.mjs [since-date]
const since = process.argv[2] || "2026-12-28";
const AMO = "https://addons.mozilla.org/api/v5";
const CWS = "https://chromewebstore.google.com";
const json = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
};
const text = async (url) => (await fetch(url)).text();

async function amoRank(query) {
  for (let page = 1, seen = 0; page <= 4; page += 1) {
    const d = await json(
      `${AMO}/addons/search/?q=${encodeURIComponent(query)}&app=firefox&type=extension&page_size=50&page=${page}`
    );
    const i = d.results.findIndex((a) => a.slug === "clickster");
    if (i !== -1) return seen + i + 1;
    seen += d.results.length;
    if (!d.next) return `not in ${seen} results`;
  }
  return "not in first 200";
}
async function cwsRank(query) {
  const page = await text(`${CWS}/search/${encodeURIComponent(query)}`);
  const ids = [...new Set(page.match(/\.\/detail\/[^"/]*\/[a-z]{32}/g) || [])];
  const i = ids.findIndex((id) => id.includes("/clickster/"));
  return i === -1 ? `not in first ${ids.length}` : i + 1;
}

const addon = await json(`${AMO}/addons/addon/clickster/`);
const ratings = await json(`${AMO}/ratings/rating/?addon=clickster&page_size=50`);
const listing = (await text(`${CWS}/detail/clickster/cfigeapanihnolppijlealboojhbhofe`))
  .replace(/<(script|style)[\s\S]*?<\/\1>/g, "")
  .replace(/<[^>]+>/g, "\n")
  .replace(/\s*\n\s*/g, "\n");
const pick = (re) => (listing.match(re) || [])[1] || "not found";

console.log(
  JSON.stringify(
    {
      date: new Date().toISOString().slice(0, 10),
      firefox: {
        version: addon.current_version.version,
        dailyUsers: addon.average_daily_users,
        weeklyDownloads: addon.weekly_downloads,
        rating: addon.ratings.average,
        ratingCount: addon.ratings.count,
        rankAutoClicker: await amoRank("auto clicker"),
        rankAutoclicker: await amoRank("autoclicker"),
      },
      chrome: {
        version: pick(/\nVersion\n([\d.]+)/),
        users: pick(/\n([\d,]+)\nusers?\n/),
        rating: pick(/\n([\d.]+) out of 5\n/),
        rankAutoClicker: await cwsRank("auto clicker"),
      },
      newFirefoxReviews: ratings.results
        .filter((r) => r.created.slice(0, 10) >= since)
        .map((r) => ({
          date: r.created.slice(0, 10),
          score: r.score,
          version: r.version && r.version.version,
          body: r.body,
        })),
    },
    null,
    2
  )
);
