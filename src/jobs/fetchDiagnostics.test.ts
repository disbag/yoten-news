import assert from "node:assert/strict";
import test from "node:test";
import { pool } from "../lib/db.js";
import { prepareSource, processSource, fetchFeedText, fetchSourceFeed } from "./fetchAndProcess.js";
import { diagnosticFor } from "./sourceDiagnostics.js";

const now = Date.parse("2026-11-02T11:45:00Z");
const source = { id: 1, name: "Fast Company", rss_url: "https://www.fastcompany.com/co-design/rss" };
const xml = (items: string) => `<rss version="2.0"><channel><title>Test</title><description>Test</description><link>https://example.com</link>${items}</channel></rss>`;
const item = (date: string, title = "Редакционная статья") => `<item><title>${title}</title><link>https://example.com/story?partner=rss</link><pubDate>${date}</pubDate></item>`;
const response = (text: string) => Promise.resolve({ xml: text, status: 200, contentType: "application/rss+xml", age: "0" });

test("реальный rss-parser и фильтр сборщика исправляют дату и узнают ссылку без меток", async t => {
  t.mock.method(Date, "now", () => now);
  t.mock.method(pool, "query", async (_sql: string, values: unknown[]) => {
    assert.deepEqual(values[0], ["https://example.com/story"]);
    return { rows: [{ link: "https://example.com/story" }] };
  });
  const d = diagnosticFor(source);
  await processSource(source, response(xml(item("2026-11-02T11:00:00"))), { count: 100 }, d, undefined, { count: 50 }, () => {});
  assert.equal(d.newestItemAt, "2026-11-02T11:00:00.000Z");
  assert.equal(d.known, 1);
  assert.equal(d.attempted, 0);
  assert.equal(d.freshItems, 1);
});
test("запоздавшая статья среди здорового RSS попадает в догрузку с отдельным бюджетом", async t => {
  t.mock.method(Date, "now", () => now);
  t.mock.method(pool, "query", async () => ({ rows: [] }));
  const previous = { at: "2026-11-02T11:30:00Z", newestItemAt: "2026-11-02T11:00:00Z", retryNeeded: false, feedError: null };
  const d = diagnosticFor(source);
  await processSource(source, response(xml(item("2026-10-31T11:00:00Z"))), { count: 100 }, d, previous, { count: 0 }, () => {});
  assert.equal(d.eligible, 1);
  assert.equal(d.deferred, 1);
  assert.equal(d.retryNeeded, true);
  assert.equal(d.attempted, 0);
});
test("рассылка и повреждённая дата получают разные причины исключения", async t => {
  t.mock.method(Date, "now", () => now);
  const s = { ...source, name: "Hyperallergic" };
  const d = diagnosticFor(s);
  const content = item("2026-11-02T11:00:00Z").replace("</item>", "<category>Newsletter</category></item>") + item("broken date");
  await processSource(s, response(xml(content)), { count: 100 }, d, undefined, { count: 50 }, () => {});
  assert.equal(d.outcomes.excluded_category, 1);
  assert.equal(d.outcomes.invalid_date, 1);
  assert.equal(d.eligible, 0);
});
test("HTML вместо RSS фиксируется как ошибка фида, а не тихое отсутствие статей", async () => {
  const d = diagnosticFor(source);
  await processSource(source, response("<html><body>Access denied</body></html>"), { count: 100 }, d, undefined, { count: 50 }, () => {});
  assert.ok(d.feedError);
  assert.equal(d.status, 200);
  assert.ok(d.fingerprint);
  assert.equal(d.retryNeeded, true);
});
test("известная статья в окне догрузки не расходует восстановительный бюджет", async t => {
  t.mock.method(Date, "now", () => now);
  t.mock.method(pool, "query", async () => ({ rows: [{ link: "https://example.com/story" }] }));
  const d = diagnosticFor(source);
  const previous = { at: "2026-11-02T11:30:00Z", newestItemAt: "2026-11-02T11:00:00Z", retryNeeded: false, feedError: null };
  await processSource(source, response(xml(item("2026-10-31T11:00:00Z"))), { count: 100 }, d, previous, { count: 0 }, () => {});
  assert.equal(d.known, 1);
  assert.equal(d.deferred, 0);
  assert.equal(d.attempted, 0);
});
test("запоздавшая статья старше 72 часов не запускает обработку", async t => {
  t.mock.method(Date, "now", () => now);
  const query = t.mock.method(pool, "query", async () => { throw new Error("Запроса к БД быть не должно"); });
  const d = diagnosticFor(source);
  const previous = { at: "2026-11-02T11:30:00Z", newestItemAt: "2026-11-02T11:00:00Z", retryNeeded: false, feedError: null };
  await processSource(source, response(xml(item("2026-10-30T10:00:00Z"))), { count: 100 }, d, previous, { count: 50 }, () => {});
  assert.equal(d.outcomes.outside_window, 1);
  assert.equal(d.attempted, 0);
  assert.equal(query.mock.callCount(), 0);
});
test("постоянный HTTP 402 не расходует три повторных запроса", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; return new Response("Access denied", { status: 402 }); });
  await assert.rejects(fetchFeedText(source.rss_url), /Status code 402/);
  assert.equal(requests, 1);
});

test("новые источники о сериалах отбирают только подходящие записи RSS", async t => {
  t.mock.method(Date, "now", () => now);
  const entry = (url: string, title: string, categories = "") =>
    `<item><title>${title}</title><link>${url}</link><pubDate>2026-11-02T11:00:00Z</pubDate>${categories}</item>`;
  const cases = [
    { name: "TVLine", kept: "https://www.tvline.com/1/series-renewed/",
      accepted: entry("https://www.tvline.com/1/series-renewed/", "Series Renewed"),
      excluded: entry("https://www.tvline.com/2/the-voice/", "The Voice Results", "<category>Recaps</category>") },
    { name: "Empire", kept: "https://www.empireonline.com/tv/reviews/series/",
      accepted: entry("https://www.empireonline.com/tv/reviews/series/", "Series Review"),
      excluded: entry("https://www.empireonline.com/movies/news/trailer/", "Movie Trailer") },
    { name: "Vulture", kept: "https://www.vulture.com/article/series.html",
      accepted: entry("http://www.vulture.com/article/series.html?utm_source=rss", "New Season", '<category domain="tags"> TV </category>'),
      excluded: entry("http://www.vulture.com/article/movie.html", "Movie News", "<category>movies</category>") +
        entry("http://www.vulture.com/article/episode.html", "A Season Revisited", "<category>tv</category><category>tv recaps</category>") },
  ];
  for (const { name, kept, accepted, excluded } of cases) {
    const s = { ...source, name };
    const d = diagnosticFor(s);
    const result = await prepareSource(s, response(xml(accepted + excluded)), d, undefined);
    assert.deepEqual(result.fresh.map(i => i.link), [kept], name);
    assert.ok(result.observations.filter(o => o.link !== kept).every(o => o.decision.startsWith("excluded_")));
  }
});

test("IGN использует резервный RSS после HTTP 403, HTML или пустой ленты", async t => {
  t.mock.method(Date, "now", () => now);
  const ign = { id: 97, name: "IGN", rss_url: "https://feeds.ign.com/ign/all" };
  const fallback = "https://feeds.feedburner.com/ign/all";
  const article = item("2026-11-02T11:00:00Z").replace("</item>", "<content:encoded>Article body from IGN</content:encoded></item>");
  for (const broken of [new Response("", { status: 403 }), new Response("<html>Client Challenge</html>"), new Response(xml(""))]) {
    const calls: string[] = [];
    const mock = t.mock.method(globalThis, "fetch", async (url: string) => {
      calls.push(url);
      return url === ign.rss_url ? broken : new Response(xml(article));
    });
    try {
      const feed = await fetchSourceFeed(ign);
      assert.deepEqual(calls, [ign.rss_url, fallback]);
      assert.equal(feed.fetchedUrl, fallback);
      assert.ok(feed.primaryFeedError);
      assert.equal(feed.atomFallback, false);
      const d = diagnosticFor(ign);
      const { fresh } = await prepareSource(ign, Promise.resolve(feed), d, undefined);
      assert.equal(fresh[0]["content:encoded"], "Article body from IGN");
    } finally { mock.mock.restore(); }
  }
});
