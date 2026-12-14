import { appendFileSync } from "node:fs";
import Parser from "rss-parser";
import { SOURCES } from "../config/sources.js";
import { describeContext } from "../lib/contentQuality.js";
import { fetchOgTags } from "../lib/ogTags.js";
import { BROWSER_USER_AGENT } from "../lib/http.js";
import { canonicalAbduzeedoLink, cmsFeedArticle } from "../lib/feedArticle.js";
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

const blogUrl = new URL("https://cms.abduzeedo.com/jsonapi/node/blog");
blogUrl.search = new URLSearchParams({
  sort: "-created",
  "filter[created][operator]": ">=",
  "filter[created][value]": String(Math.floor(Date.now() / 1000) - 72 * 3600),
  "fields[node--blog]": "title,created,path,body,field_image",
  "fields[file--file]": "uri",
  include: "field_image",
}).toString();

async function probeAbduzeedo() {
  let status: number | undefined;
  let contentType: string | null = null;
  try {
    const response = await fetch(blogUrl, {
      headers: { Accept: "application/vnd.api+json", "User-Agent": BROWSER_USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
    status = response.status;
    contentType = response.headers.get("content-type");
    if (!response.ok) throw new Error(`HTTP ${status}`);
    const payload = await response.json() as {
      data: {
        attributes: { title?: string; created?: string; path?: { alias?: string }; body?: { processed?: string } };
        relationships?: { field_image?: { data?: { id: string } } };
      }[];
      included?: { id: string; attributes: { uri?: { url?: string } } }[];
    };
    const covers = new Set((payload.included ?? [])
      .filter(file => file.attributes.uri?.url?.startsWith("/sites/default/files/"))
      .map(file => file.id));
    const links = new Set<string>();
    let withText = 0, withCover = 0, withGallery = 0;
    for (const { attributes, relationships } of payload.data) {
      const alias = attributes.path?.alias;
      if (!alias?.startsWith("/") || alias.startsWith("//") || !attributes.title?.trim() ||
          !Number.isFinite(Date.parse(attributes.created ?? ""))) continue;
      const link = canonicalAbduzeedoLink(new URL(alias, blogUrl).href);
      if (links.has(link)) continue;
      links.add(link);
      const html = attributes.body?.processed;
      const article = cmsFeedArticle(html && `<div class="field--name-body">${html}</div>`, link);
      if (article?.excerpt) withText++;
      const cover = relationships?.field_image?.data?.id;
      if (cover && covers.has(cover)) withCover++;
      if ((article?.gallery?.length ?? 0) > 1) withGallery++;
    }
    return { status, contentType, records: payload.data.length, dated: links.size, withText, withCover, withGallery };
  } catch (error) {
    return { status, contentType, error: (error as Error).message };
  }
}

const abduzeedo = await probeAbduzeedo();
const report = { checkedAt: new Date().toISOString(), azure: feeds, guardian: pages, abduzeedo };
console.log(JSON.stringify(report, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) {
  const body = [
    "## Abduzeedo",
    "error" in abduzeedo
      ? `JSON:API — ${abduzeedo.error}`
      : `JSON:API — HTTP ${abduzeedo.status}, записей ${abduzeedo.records}, с датой ${abduzeedo.dated}, с текстом ${abduzeedo.withText}, с обложкой ${abduzeedo.withCover}, с галереей ${abduzeedo.withGallery}.`,
    "",
    "## Azure",
    ...feeds.map(feed => `- [${feed.kind}](${feed.url}): ${feed.status ?? "HTTP —"}, ${feed.error ? "ошибка загрузки или разбора" : `${feed.items} записей`}`),
    "",
    "## The Guardian",
    ...pages.map((page, index) => `- [Статья ${index + 1}](${page.url}): ${page.error ? (/^Status \d{3}$/.test(page.error) ? page.error : "ошибка загрузки") : `${page.chars} символов, ${page.method}`}`),
    "",
  ].join("\n");
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
}
