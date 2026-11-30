import { appendFileSync } from "node:fs";
import Parser from "rss-parser";
import { SOURCES } from "../config/sources.js";
import { describeContext } from "../lib/contentQuality.js";
import { fetchOgTags } from "../lib/ogTags.js";
import { fetchFeedText } from "./fetchAndProcess.js";

// Одни и те же ссылки позволяют сравнить ответы рабочей среды с замером аудита.
const GUARDIAN_ARTICLES = [
  "world/2026/nov/30/spain-election-spain-winners-losers-next-pedro-sanchez-rightwing",
  "world/2026/nov/30/ukraine-war-briefing-russian-attacks-kill-five",
  "books/2026/nov/30/country-diary-1926-walk-across-hampstead-heath-john-keats",
  "world/2026/nov/30/chile-arrests-french-runners-trespassing-giant-of-tarapaca-atacama-desert",
  "world/2026/nov/29/the-shenzhen-summit-and-the-sudetenland",
  "artanddesign/2026/nov/29/letter-pamela-howard-obituary",
  "world/2026/nov/29/keeping-ukraine-trains-running-threat-drone-attacks",
  "world/2026/nov/29/spain-bellwether-election-big-repercussions-europe-world",
  "world/2026/nov/29/ukraine-war-briefing-kyiv-restricts-media-reporting-of-damage-to-key-infrastructure-from-russian-strikes",
];

const guardian = SOURCES.find(source => source.name === "The Guardian");
const azure = SOURCES.find(source => source.name === "Azure");
if (!guardian || !azure?.fallbackAtomUrl) throw new Error("В конфигурации отсутствует The Guardian или фиды Azure");

const parser = new Parser();
const feeds = await Promise.all([
  { kind: "RSS", url: azure.rssUrl },
  { kind: "Atom", url: azure.fallbackAtomUrl },
].map(async ({ kind, url }) => {
  let status: number | undefined;
  try {
    const response = await fetchFeedText(url, 1, azure.feedUserAgent);
    status = response.status;
    const parsed = await parser.parseString(response.xml);
    return { kind, url, status, items: parsed.items.length };
  } catch (error) {
    const err = error as Error & { status?: number };
    return { kind, url, status: status ?? err.status, error: err.message };
  }
}));

const pages = await Promise.all(GUARDIAN_ARTICLES.map(async path => {
  const url = new URL(path, guardian.homepageUrl + "/").href;
  try {
    const page = await fetchOgTags(url, guardian.contentSelector, guardian.gallery);
    const text = describeContext(page.excerpt ?? "", "page");
    return { url, chars: text.chars, substantial: !text.isThin, method: page.extraction?.method ?? "none" };
  } catch (error) {
    return { url, error: (error as Error).message };
  }
}));

const report = { checkedAt: new Date().toISOString(), azure: feeds, guardian: pages };
console.log(JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
  const body = [
    "## Azure",
    ...feeds.map(feed => `- [${feed.kind}](${feed.url}): ${feed.status ?? "HTTP —"}, ${feed.error ? "ошибка загрузки или разбора" : `${feed.items} записей`}`),
    "",
    "## The Guardian",
    ...pages.map((page, index) => `- [Статья ${index + 1}](${page.url}): ${page.error ? (/^Status \d{3}$/.test(page.error) ? page.error : "ошибка загрузки") : `${page.chars} символов, ${page.method}`}`),
    "",
  ].join("\n");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
}
