import test from "node:test";
import assert from "node:assert/strict";
import * as cheerio from "cheerio";
import { fetchOgTags, parseArticleHtml, extractFeedGallery } from "../lib/ogTags.js";
import { cleanFeedMarkup, descriptionArticle, sufficientFeedArticle } from "../lib/feedArticle.js";
import { SOURCES } from "../config/sources.js";

const text = "The design studio created a new identity with typography and photographs for the project. ".repeat(10);
const cmsHtml = `<article><footer>Submitted by editor</footer><div class="field--name-body"><p>${text}</p><img src="/sites/default/files/one.jpg"><img src="/sites/default/files/two.jpg"></div><aside>Other articles</aside></article>`;

test("CMS: только тело статьи и абсолютные адреса галереи", () => {
  const result = parseArticleHtml(cmsHtml, "https://cms.abduzeedo.com/story", "article .field--name-body", "abduzeedo");
  assert.equal(result.excerpt, text.trim());
  assert.deepEqual(result.gallery, ["https://cms.abduzeedo.com/sites/default/files/one.jpg", "https://cms.abduzeedo.com/sites/default/files/two.jpg"]);
});

test("Abduzeedo: одна резервная попытка при 403 и при пустом HTTP 200", async t => {
  for (const status of [403, 200]) {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      calls.push(String(url));
      return calls.length === 1 ? new Response("<p>Challenge</p>", { status }) : new Response(cmsHtml);
    });
    const result = await fetchOgTags("https://abduzeedo.com/story/?utm_source=rss", ".article-body", "abduzeedo");
    assert.equal(result.retrieval, "abduzeedo-cms");
    assert.equal(result.excerpt, text.trim());
    assert.deepEqual(calls, ["https://abduzeedo.com/story/?utm_source=rss", "https://cms.abduzeedo.com/story"]);
    t.mock.restoreAll();
  }
});

test("Abduzeedo: исправная страница не требует CMS", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(`<div class="article-body">${text}</div>`));
  assert.equal((await fetchOgTags("https://abduzeedo.com/story", ".article-body", "abduzeedo")).retrieval, undefined);
  assert.equal(fetch.mock.callCount(), 1);
});

test("Abduzeedo: отказ CMS не повторяется, заглушка 200 не становится статьёй", async t => {
  for (const status of [403, 503, 200]) {
    // Первый отказ всегда окончательный; 503 проверяем только у CMS.
    let count = 0;
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response("<p>Access denied</p>", { status: ++count === 1 ? 403 : status }));
    await assert.rejects(fetchOgTags("https://abduzeedo.com/story", ".article-body", "abduzeedo"), /CMS:/);
    assert.equal(fetch.mock.callCount(), 2);
    t.mock.restoreAll();
  }
});

test("CMS fallback не применяется к другим доменам", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("Denied", { status: 403 }));
  await assert.rejects(fetchOgTags("https://example.com/story", undefined, "abduzeedo"), /403/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("Полный description: без скриптов, с фото; короткий анонс требует страницу", () => {
  const html = descriptionArticle(`<script>${"junk ".repeat(200)}</script><p>${text}</p><img src="https://www.gamespot.com/wp-content/uploads/a.jpg"><img src="https://www.gamespot.com/wp-content/uploads/b.jpg">`)!;
  assert.ok(!html.includes("junk"));
  assert.ok(sufficientFeedArticle(cheerio.load(html).text()));
  assert.equal(extractFeedGallery(html, "https://www.gamespot.com/story", "gamespot").length, 2);
  assert.equal(sufficientFeedArticle("Short teaser"), false);
  assert.equal(sufficientFeedArticle(undefined), false);
  assert.equal(descriptionArticle(undefined), undefined);
  assert.deepEqual(SOURCES.filter(s => s.feedDescriptionIsFull).map(s => s.name).sort(), ["Designcollector", "Fast Company", "GameSpot"]);
});

test("The Moscow Times: именованный клиент, текст статьи и только редакционные фото", async t => {
  const source = SOURCES.find(s => s.name === "The Moscow Times")!;
  const cdn = "https://static.themoscowtimes.com/image/article_1360";
  const request = t.mock.method(globalThis, "fetch", async (_input: string, init?: RequestInit) => {
    assert.match(new Headers(init?.headers).get("User-Agent") ?? "", /^Yoten RSS Reader/);
    return new Response(`<meta property="og:image" content="${cdn}/cover.jpg">
      <article class="article"><div class="article__body"><p>${text}</p>
        <a class="reference"><img src="${cdn}/other.jpg">Related story</a>
        <figure><img src="${cdn}/inside.jpg"></figure>
      </div></article><article class="card"><img src="${cdn}/related.jpg"></article>`);
  });
  const result = await fetchOgTags(source.homepageUrl + "/story", source.contentSelector, source.gallery);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result.excerpt, text.trim());
  assert.equal(result.image, cdn + "/cover.jpg");
  assert.deepEqual(result.gallery, [cdn + "/cover.jpg", cdn + "/inside.jpg"]);
});

test("подписи фотогалереи THR дополняют короткий анонс без соседних карточек", () => {
  const html = `<article><p>Короткий анонс</p><div class="pmc-fallback-list-item"><h2>Премьера</h2><p>${text}</p></div></article><aside>Related stories</aside>`;
  const result = parseArticleHtml(html, "https://www.hollywoodreporter.com/gallery/premiere/");
  assert.ok(result.excerpt?.includes(text.trim()));
  assert.ok(result.excerpt?.includes("Премьера"));
  assert.ok(!result.excerpt?.includes("Related stories"));
});

test("Промоблоки исключаются из HTML и RSS, соседние редакционные абзацы сохраняются", () => {
  const cases = [
    ["theguardian.com", '<aside aria-label="newsletter promotion"><p>Newsletter</p><img src="/promo.jpg"></aside>'],
    ["hyperallergic.com", '<p>Want to take part? Check out our submission guidelines</p><aside class="paywall content-cta">Register</aside>'],
    ["variety.com", '<p><a>Oscar category page with rankings&gt;&gt;&gt;</a></p>'],
  ];
  for (const [host, promo] of cases) {
    const html = `<article><p>${text}</p>${promo}<p>Final paragraph.</p></article>`;
    const url = `https://${host}/report`;
    assert.equal(parseArticleHtml(html, url, "article").excerpt, text.trim() + " Final paragraph.");
    const feed = cheerio.load(cleanFeedMarkup(html, url)!);
    assert.equal(feed.text().replace(/\s+/g, " ").trim(), text.trim() + " Final paragraph.");
    assert.equal(feed("img").length, 0);
  }
});

test("Fortune: заголовок URL может относиться ко второму сюжету дайджеста", () => {
  const html = `<article class="article-content"><h3>ONE BIG THING</h3><h2>Other news</h2><p>Unrelated introduction</p>
    <div class="paywall"><h3>MORE FROM FORTUNE</h3><p>Related story</p><h3>Politics</h3>
    <h2>Congress prepares final committee report</h2><p>${text}</p>
    <h3>THE MARKETS</h3><p>Unrelated conclusion</p></div></article>`;
  const url = "https://fortune.com/2026/12/03/congress-prepares-final-committee-report/";
  assert.equal(parseArticleHtml(html, url).excerpt, text.trim());
  assert.doesNotMatch(cheerio.load(cleanFeedMarkup(html, url)!).text(), /Related story|Unrelated/);
});

test("The New Yorker: журнальная карикатура отделена от иллюстраций статьи", () => {
  const cover = "https://media.newyorker.com/photos/cover/master/w_1280,c_limit/cover.jpg";
  const illustration = "https://media.newyorker.com/photos/art/master/w_1280,c_limit/art.jpg";
  const cartoon = "https://media.newyorker.com/cartoons/123/master/cartoon.jpg";
  const html = `<meta property="og:image" content="${cover}"><article><div class="body__inner-container">
    <figure class="AssetEmbedWrapper asset-embed"><div class="responsive-cartoon"><a class="responsive-cartoon__image-link" href="/cartoon/a123"><img src="${cartoon}"></a></div></figure>
    <figure class="AssetEmbedWrapper asset-embed"><img src="${illustration}"></figure></div></article>`;
  const parse = (path: string) => parseArticleHtml(html, "https://www.newyorker.com" + path, undefined, "condenast").gallery;
  assert.deepEqual(parse("/magazine/2026/12/14/the-eternal-light-of-akari"), [cover, illustration]);
  for (const path of ["/cartoon/a123", "/magazine/2026/12/14/the-cartoonist"]) {
    assert.deepEqual(parse(path), [cover, cartoon, illustration]);
  }
});

test("Vulture: редакционный текст без подписки и рекомендаций", () => {
  const source = SOURCES.find(s => s.name === "Vulture")!;
  const html = `<article><div class="article-content">
    <p>Sign up for <a href="/promo/series-newsletter-sign-up.html">TV Club</a> to read more.</p>
    <p>${text}</p>
    <div class="related"><h2>Related stories</h2><p>Unrelated recommendation</p></div>
    <div class="newsletter-flex-text initially-hidden"><h3>Sign up for the Vulture Daily</h3></div>
    <p>Final editorial paragraph.</p>
  </div></article>`;
  const result = parseArticleHtml(html, source.homepageUrl + "/article/story.html", source.contentSelector);
  assert.equal(result.excerpt, text.trim() + " Final editorial paragraph.");
});
