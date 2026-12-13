import "dotenv/config";
import Parser from "rss-parser";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { pool, toVectorLiteral } from "../lib/db.js";
import { cleanupBrowsers } from "../lib/browserAccounts.js";
import { embed } from "../lib/embeddings.js";
import { summarizeArticle, MIN_DETAIL_CONTEXT_LENGTH, type SummaryModel } from "../lib/summarizer.js";
import { backfillArticleTitles } from "./translateTitles.js";
import { SummaryQualityError } from "../lib/summaryQuality.js";
import { queueSummaryAlert, flushSummaryAlerts, queueCoverageAlerts } from "./summaryAlerts.js";
import {
  fetchOgTags,
  extractFeedGallery,
  feedCover,
  galleryFromRss,
  normalizeCover,
  MAX_ARTICLE_CHARS,
  type OgTags,
} from "../lib/ogTags.js";
import { findAndAssignGroup } from "../lib/grouping.js";
import { SOURCES, type SourceConfig } from "../config/sources.js";
import { GeminiQuotaExhaustedError } from "../lib/gemini.js";
import { acquireLock, releaseLock, heartbeat } from "../lib/fetchLock.js";
import { assignThreads } from "../lib/threads.js";
import { isAd } from "../lib/adFilter.js";
import { BROWSER_USER_AGENT, sleep } from "../lib/http.js";
import { stripExclusiveSuffix } from "../lib/titleTranslation.js";
import { descriptionArticle, sufficientFeedArticle, canonicalAbduzeedoLink, cmsFeedArticle, cleanFeedMarkup } from "../lib/feedArticle.js";
import { newsSitemapRss } from "../lib/newsSitemap.js";
import { clipArticleText } from "../lib/articleText.js";
import { describeContext, type ContentOrigin } from "../lib/contentQuality.js";
import { loadContentRepairs, claimContentRepair, recordNoText, resolveContentRepair } from "./contentRepairs.js";
import { normalizeFeedDate, fetchWindowHours, inFetchWindow, freshFirst, claimRecoverySlot, type PreviousFetch } from "./fetchPolicy.js";
import { initCoverage, observeLinks, completeCoverage, coverageReport, type CoverageAlert, type ObservedLink } from "./fetchCoverage.js";
import { diagnosticFor, fingerprint, initDiagnostics, outcome, persistDiagnostics, recordExtraction, type SourceDiagnostic, type FeedResponse } from "./sourceDiagnostics.js";

// dc:content/content:encoded — некоторые издания (Wallpaper — Future plc,
// Lifehacker — Ziff Davis) кладут туда ПОЛНЫЙ, уже чистый текст статьи прямо
// в фид — без похода на саму страницу. Полезно, когда страница слишком
// тяжёлая для fetchHtmlChunk (см. ogTags.ts, лимит 500КБ) и обычное
// извлечение абзацев ничего не находит (так было с Wallpaper). content:encoded
// — стандартный тег из RSS content-модуля, rss-parser его видит, но не
// подставляет в item.content (там короткий item.description) — читаем
// напрямую по ключу, как и нестандартный dc:content.
// media:content — картинка прямо в RSS-фиде (NYT и, вероятно, другие издания
// на этом же RSS-модуле). Нужен как fallback именно для изданий вроде NYT,
// которые блокируют fetchOgTags (см. комментарий у og-запроса ниже) — без
// og:image со страницы это единственный источник картинки, который у нас
// вообще есть.
type MediaContent = { $: { url: string; medium?: string } };
type FeedItem = {
  "dc:content"?: string;
  "content:encoded"?: string;
  "media:content"?: MediaContent | MediaContent[];
};
const parser = new Parser<Record<string, never>, FeedItem>({
  customFields: { item: ["dc:content", "content:encoded", "media:content"] },
});

function extractFeedImage(media: MediaContent | MediaContent[] | undefined): string | undefined {
  const items = Array.isArray(media) ? media : media ? [media] : [];
  return items.find((m) => !m.$.medium || m.$.medium === "image")?.$.url;
}

// <enclosure> с картинкой — обложка у фидов без media:content (Abduzeedo,
// Dezeen). Нужна там же, где media:content: когда страница статьи боту не
// открылась. Адрес с http:// (так у Dezeen) переводим на https.
function extractEnclosureImage(enclosure: { url?: string; type?: string } | undefined): string | undefined {
  if (!enclosure?.url || !/^https?:\/\//i.test(enclosure.url)) return undefined;
  if (!/^image\//i.test(enclosure.type ?? "")) return undefined;
  return enclosure.url.replace(/^http:\/\//i, "https://");
}
const DEDUPE_THRESHOLD = Number(process.env.DEDUPE_THRESHOLD ?? 0.75);
// Мягче обычного порога — только для пар, где хотя бы одна статья без
// полного текста страницы (см. isThin в findAndAssignGroup/grouping.ts).
const THIN_DEDUPE_THRESHOLD = Number(process.env.THIN_DEDUPE_THRESHOLD ?? 0.65);
// Пороги по заголовкам (эмбеддинг одного заголовка) — второй сигнал к
// сходству тел, см. комментарий у titleThreshold в src/lib/grouping.ts.
const TITLE_DEDUPE_THRESHOLD = Number(process.env.TITLE_DEDUPE_THRESHOLD ?? 0.8);
const TITLE_ASSIST_THRESHOLD = Number(process.env.TITLE_ASSIST_THRESHOLD ?? 0.7);
const TITLE_ASSIST_BODY_THRESHOLD = Number(process.env.TITLE_ASSIST_BODY_THRESHOLD ?? 0.58);
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS ?? 7);
// Через сколько часов статья без саммари считается следом оборванного прогона
// и удаляется (см. cleanupOld).
const ORPHAN_HOURS = 3;
// Сбор берёт статьи за последние сутки (см. isWithinFetchWindow) — RSS-фиды
// изданий часто отдают материалы за несколько дней. FETCH_SINCE_DAYS=1
// расширяет окно ещё на сутки назад — для разовой докатки после перерыва.
const FETCH_SINCE_DAYS = Number(process.env.FETCH_SINCE_DAYS ?? 0);
// Свободный тариф Gemini ограничивает "-lite" модели 15 запросами в минуту
// НА КЛЮЧ — 4 секунды между запросами держит нас точно на этой границе.
// Раньше пауза была 1с (~60 запросов/мин, вчетверо больше лимита), из-за
// чего каждый ключ мгновенно упирался в 429 и ключи/модели (см. ротацию в
// src/lib/gemini.ts) перебирались почти на каждой статье — само по себе не
// ломалось (429 не считается за фатальную ошибку, пока не исчерпаны все
// ключи и все модели разом), но это шумно и означает, что мы искусственно
// жжём дневную квоту retry'ями быстрее, чем нужно.
const REQUEST_INTERVAL_MS = 4000;

// Перегрузка моделей у Google (503 на всех ключах и моделях при целых
// лимитах, см. GeminiQuotaExhaustedError.unavailable) обычно точечная:
// следующая статья через минуту часто проходит. Раньше весь прогон падал на
// первой же такой статье — реальный случай, 4 прогона подряд с "лимиты
// исчерпаны", хотя квота в AI Studio почти не тронута. Теперь пропускаем
// статью (её подхватит следующий прогон) и останавливаемся, только если
// перегружено несколько статей подряд — тогда это уже не точечный сбой.
// Исчерпанная квота по-прежнему останавливает сразу.
const MAX_OVERLOADED_IN_ROW = 3;
let overloadedInRow = 0;

function toleratesOverload(err: GeminiQuotaExhaustedError): boolean {
  if (!err.unavailable) return false;
  overloadedInRow += 1;
  return overloadedInRow < MAX_OVERLOADED_IN_ROW;
}

// Guardian (и, вероятно, другие издания с тем же форматом) ведёт "live"-блоги
// — одна страница на весь день, куда постоянно дописываются апдейты сразу по
// НЕСКОЛЬКИМ разным темам (реальный случай: заголовок "Victoria police
// officer charged with assault...; embattled builders Bathla given 12-month
// lifeline" — две никак не связанные истории в одном URL). Это не единичный
// инфоповод, а скорее дайджест: наш скрапер честно вытаскивает текст
// страницы, но раз она затрагивает сразу несколько тем, эмбеддинг оказывается
// похож на КАЖДУЮ из них по отдельности — из-за чего live-блог ложно
// склеивался с отдельной статьёй ровно про одну из своих многих тем. Формат
// URL у Guardian стабильный (/live/YYYY/mon/DD/...) — проще и надёжнее
// отсечь такие страницы совсем, чем пытаться разделить их на отдельные
// новости или чинить кластеризацию под этот формат.
const LIVE_BLOG_LINK_PATTERN = /\/live\/\d{4}\/\w{3}\/\d{2}\//;

// Ежедневная рубрика The New Yorker (одна карикатура в день, без единого
// абзаца связного текста) — реальный случай: и RSS-сниппет, и og:description
// у КАЖДОГО выпуска — фиксированный шаблонный текст ("A drawing that riffs
// on the latest news and happenings." / "See today's Daily Cartoon."), один
// и тот же из раза в раз, без единого факта. Так как это НЕПУСТОЙ текст,
// проверка "aiSummary === title" (см. ниже, ловит случаи, где модель
// сигналит NO_CONTENT) не срабатывает — модель просто переводит шаблонную
// фразу на русский ("Рисунок обыгрывает последние новости и события."),
// и такая "статья" молча проходит в ленту без единого слова о том, что на
// самом деле на карикатуре. Отсекаем по стабильному формату URL
// (/cartoons/daily-cartoon/...) до саммаризации, как и live-блоги выше.
const DAILY_CARTOON_LINK_PATTERN = /\/cartoons\/daily-cartoon\//;

// Обычное окно — последние 24 часа от момента прогона (DIS-66), а не "сегодня по
// UTC", как было раньше. При окне по календарной дате статья, опубликованная
// незадолго до полуночи UTC, но попавшая в фид уже после неё (CDN держит фид
// в кеше: ArchitectureAU — 2 часа, Abduzeedo — 4), считалась вчерашней и
// терялась насовсем; по прикидке 16 октября так пропадало 20–25 новостей в
// сутки. Повторов скользящее окно не даёт: уже обработанные ссылки отсекает
// проверка по articles и skipped_links. Дата в будущем (часовой пояс издания
// указан с ошибкой) допускается в пределах тех же суток. FETCH_SINCE_DAYS=N
// расширяет окно ещё на N суток назад — для ручной догрузки.
// После первого диагностируемого прогона неизвестные ссылки проверяются
// также в перекрытии до 72 часов; догрузка ограничена отдельно от свежих.
// Заголовки The Verge приходят с кодами символов («Apple&#8217;s HomeView»),
// и так они попадали в базу, промпты и заголовок страницы поста (23 статьи
// за неделю, DIS-36). Раскодируем одним проходом, чтобы «&amp;#8217;»
// осталось текстом «&#8217;», а не превратилось в апостроф.
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", hellip: "…",
  mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};
function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (entity, code: string) => {
    if (code[0] !== "#") return NAMED_ENTITIES[code.toLowerCase()] ?? entity;
    const point = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  });
}

function stripHtml(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function isGif(url: string): boolean {
  return /\.gif(?:$|[?#])/i.test(url);
}

// WordPress по умолчанию дописывает в конец content:encoded служебную
// строку "The post <заголовок> appeared first on <сайт>." (Dezeen,
// designboom, Monocle; у Colossal — "The article …") — это не текст статьи,
// а с ним одинаковый хвост попадал бы в эмбеддинг каждой статьи издания.
// sourceFooter — собственный хвост издания (см. feedFooterPattern в
// src/config/sources.ts), он стоит перед этой строкой.
function stripFeedFooter(text: string, sourceFooter?: RegExp): string {
  const withoutWordPress = text.replace(/\s*The (?:post|article) .{1,400}? appeared first on .{1,120}?\.?\s*$/i, "");
  return sourceFooter ? withoutWordPress.replace(sourceFooter, "") : withoutWordPress;
}

function excludesFeedCategory(config: SourceConfig | undefined, categories: unknown[] = []): boolean {
  const { requiredCategoryPattern, skipCategoryPattern } = config ?? {};
  if (!requiredCategoryPattern && !skipCategoryPattern) return false;
  // Рубрика с атрибутом domain приходит из rss-parser объектом с полем _.
  const names = categories.map(c => typeof c === "string" ? c : (c as { _?: unknown } | null)?._)
    .filter((name): name is string => typeof name === "string")
    .map(name => name.trim());
  if (requiredCategoryPattern && !names.some(name => requiredCategoryPattern.test(name))) return true;
  return Boolean(skipCategoryPattern && names.some(name => skipCategoryPattern.test(name)));
}

// Некоторые издания (напр. Telegraph) блокируют запросы node:http/https по
// TLS-отпечатку, но пропускают fetch() с браузерным User-Agent — поэтому
// забираем текст сами, а не через parser.parseURL().
//
// Ретраи — реальный случай: Variety стабильно проходит через curl (свежий
// DNS-резолв на каждый запрос), но у Node/undici иногда (не всегда — из 5
// подряд попыток упала только 1) ловит ConnectTimeoutError на TLS-хендшейке
// (10с) к их CDN — судя по всему, отдельные edge-ноды у них периодически
// подвисают, а не блокировка/смена доступа. Один короткий повтор перекрывает
// такие разовые сбои, не тратя много времени на источник, который в
// остальном доступен.
//
// AbortSignal.timeout — без явного таймаута fetch() в Node может зависнуть на
// источнике, который держит соединение открытым, ничего не отдавая (не
// ошибка, а именно тишина) — тогда retry не срабатывает вообще, потому что
// первая попытка никогда не завершается. Реальный случай — весь прогон
// зависал на одном источнике на десятки минут, пока не упирался в
// timeout-minutes джобы или его не останавливали вручную.
export async function fetchFeedText(rssUrl: string, attempts = 3, userAgent = BROWSER_USER_AGENT): Promise<FeedResponse> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(rssUrl, {
        headers: {
          "User-Agent": userAgent,
          Accept: "application/rss+xml, application/xml, text/xml, */*",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw Object.assign(new Error(`Status code ${res.status}`), { status: res.status });
      return { xml: await res.text(), status: res.status, contentType: res.headers.get("content-type"), age: res.headers.get("age") };
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (attempt === attempts || (status && status >= 400 && status < 500 && status !== 408 && status !== 429)) throw err;
      await sleep(1000 * attempt);
    }
  }
  throw new Error("unreachable"); // для TypeScript — цикл выше либо вернёт, либо бросит
}

// Ленты скачиваются заранее, по FEED_CONCURRENCY сразу: по одной это была
// почти минута каждого прогона (~75 лент по 0,3–1,5 с), а обработка статей
// всё равно идёт по очереди. Ответ ленты ждёт своей очереди в памяти — это
// сотни килобайт на ленту.
const FEED_CONCURRENCY = 8;
export async function fetchSourceFeed(source: { name: string; rss_url: string }): Promise<FeedResponse> {
  const config = SOURCES.find(s => s.name === source.name);
  if (!config || (!config.primaryFeedUrl && !config.fallbackRssUrl && !config.fallbackAtomUrl && !config.fallbackNewsSitemapUrl) || source.rss_url !== config.rssUrl) {
    return fetchFeedText(source.rss_url, undefined, config?.feedUserAgent);
  }
  const primaryUrl = config.primaryFeedUrl ?? source.rss_url;
  const fallbackUrl = config.fallbackRssUrl ?? config.fallbackAtomUrl ?? config.fallbackNewsSitemapUrl ?? source.rss_url;
  let primaryError: string;
  try {
    // Две сетевые попытки основного канала, одна резервного — максимум
    // три запроса суммарно. Невалидный/пустой XML тоже включает резерв.
    const response = await fetchFeedText(primaryUrl, 2, config.feedUserAgent);
    const feed = await parser.parseString(response.xml);
    if (!feed.items.some(item => item.title && item.link && item.isoDate &&
      Number.isFinite(Date.parse(item.isoDate)) &&
      (source.name !== "Abduzeedo" || cmsFeedArticle(item.content, item.link)))) {
      throw new Error("RSS не содержит пригодных статей");
    }
    return { ...response, fetchedUrl: primaryUrl };
  } catch (err) { primaryError = (err as Error).message.slice(0, 500); }
  console.log(`  ${source.name}: основной RSS недоступен (${primaryError}), резерв ${fallbackUrl}`);
  try {
    const response = await fetchFeedText(fallbackUrl, 1, config.feedUserAgent);
    if (config.fallbackNewsSitemapUrl) {
      return { ...response, xml: newsSitemapRss(response.xml, fallbackUrl), fetchedUrl: fallbackUrl, primaryFeedError: primaryError };
    }
    const feed = await parser.parseString(response.xml);
    if (!feed.items.some(item => item.title && item.link && item.isoDate && Number.isFinite(Date.parse(item.isoDate)) && (!config.fallbackAtomUrl || Boolean(item.content?.trim())))) {
      throw new Error("Резервный RSS не содержит пригодных статей");
    }
    return { ...response, fetchedUrl: fallbackUrl, primaryFeedError: primaryError, atomFallback: Boolean(config.fallbackAtomUrl) };
  } catch (err) {
    throw Object.assign(new Error(`Основной RSS: ${primaryError}; резервный RSS: ${(err as Error).message}`),
      { status: (err as { status?: number }).status });
  }
}

function prefetchFeeds(sources: { name: string; rss_url: string }[]): Map<string, Promise<FeedResponse>> {
  const tasks = sources.map(({ name, rss_url: url }) => {
    let settle!: { resolve: (xml: FeedResponse) => void; reject: (err: unknown) => void };
    const promise = new Promise<FeedResponse>((resolve, reject) => (settle = { resolve, reject }));
    promise.catch(() => {}); // ошибку прочитает processSource; до тех пор она не "необработанная"
    return { url, name, promise, settle };
  });
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++];
      await fetchSourceFeed({ name: task.name, rss_url: task.url }).then(task.settle.resolve, task.settle.reject);
    }
  };
  for (let i = 0; i < FEED_CONCURRENCY; i++) void worker();
  return new Map(tasks.map((t) => [t.url, t.promise]));
}

export async function prepareSource(
  source: { id: number; name: string; rss_url: string },
  feedText: Promise<FeedResponse>, diagnostic: SourceDiagnostic, previous: PreviousFetch | undefined
) {
  // Ручной override контент-селектора для этого издания, если задан в
  // конфиге (см. contentSelector в src/config/sources.ts) — источники
  // синхронизируются в БД через db:init, но сам селектор там не хранится
  // (это dev-time настройка парсинга, не пользовательские данные), поэтому
  // ищем его в конфиге по имени.
  const sourceConfig = SOURCES.find((s) => s.name === source.name);
  // У фида раздела (extraFeeds) в логе рядом с названием — его адрес, иначе
  // фиды одного издания не различить.
  const isExtraFeed = sourceConfig?.extraFeeds?.includes(source.rss_url);
  console.log(`→ ${source.name}${isExtraFeed ? ` (${source.rss_url.replace(/^https?:\/\/(?:www\.)?/, "")})` : ""}`);
  const now = Date.now();
  diagnostic.windowHours = fetchWindowHours(previous, now, FETCH_SINCE_DAYS);
  let feed;
  try {
    const response = await feedText;
    diagnostic.status = response.status;
    diagnostic.contentType = response.contentType;
    diagnostic.age = response.age;
    diagnostic.fetchedUrl = response.fetchedUrl ?? source.rss_url;
    diagnostic.primaryFeedError = response.primaryFeedError;
    diagnostic.fingerprint = fingerprint(response.xml);
    feed = await parser.parseString(response.xml);
    if (response.atomFallback) {
      for (const item of feed.items) {
        // rss-parser кладёт полный Atom <content> в item.content, а не content:encoded.
        item["content:encoded"] ??= item.content;
        item.content = item.summary ?? "";
        item.contentSnippet = stripHtml(item.content) || undefined;
      }
    }
  } catch (err) {
    diagnostic.status ??= (err as { status?: number }).status ?? null;
    diagnostic.feedError = (err as Error).message.slice(0, 500);
    diagnostic.retryNeeded = true;
    console.error(`  не удалось получить RSS: ${(err as Error).message}`);
    return { fresh: [], observations: [], repairLinks: [] as string[] };
  }

  diagnostic.items = feed.items.length;
  // Проверяем неизвестные ссылки в перекрытии даже у здорового RSS: один
  // запоздалый элемент может появиться среди множества свежих публикаций.
  const scanHours = previous && FETCH_SINCE_DAYS === 0 ? Math.max(72, diagnostic.windowHours) : diagnostic.windowHours;
  const observations: ObservedLink[] = [];
  const candidates = feed.items.filter((item): item is typeof item & { link: string; title: string } => {
    if (source.name === "Abduzeedo" && item.link) item.link = canonicalAbduzeedoLink(item.link);
    item.isoDate = normalizeFeedDate(item.pubDate, item.isoDate, sourceConfig?.feedDateOffset);
    if (item.isoDate && (!diagnostic.newestItemAt || item.isoDate > diagnostic.newestItemAt)) diagnostic.newestItemAt = item.isoDate;
    if (inFetchWindow(item.isoDate, now, 24)) diagnostic.freshItems++;
    const sample = { title: item.title?.slice(0, 200), link: item.link?.slice(0, 2048), rawDate: item.pubDate?.slice(0, 100), date: item.isoDate, decision: "eligible" };
    if ((diagnostic.snapshot ??= []).length < 10) diagnostic.snapshot.push(sample);
    const observe = (decision: string) => {
      if (item.link && /^https?:\/\//i.test(item.link) && decision !== "outside_window") {
        observations.push({ link: sourceConfig?.stripLinkQuery ? item.link.replace(/[?#].*$/, "") : item.link,
          title: stripHtml(item.title ?? "").slice(0, 400), publishedAt: item.isoDate ?? null, decision });
      }
    };
    const reject = (reason: string) => { outcome(diagnostic, reason); sample.decision = reason; observe(reason); return false; };
    if (!item.link || !item.title) return reject("missing_title_link");
    // Заголовок идёт в эмбеддинг (в том числе отдельный вектор заголовка, см.
    // grouping.ts) и в промпт: Hearst (Esquire, Car and Driver) размечает в
    // нём названия фильмов тегами <i><em>, а The Art Newspaper оборачивает
    // заголовки в пробелы и переносы строк.
    item.title = stripExclusiveSuffix(stripHtml(item.title));
    if (!item.title) return reject("missing_title_link");
    // Ссылка из чужого фида попадает прямо в <a href> карточки, а React 18
    // не блокирует javascript:-ссылки — взломанный фид издания дал бы XSS.
    if (!/^https?:\/\//i.test(item.link)) return reject("invalid_link");
    if (source.name === "Vulture") item.link = item.link.replace(/^http:\/\/(www\.vulture\.com\/)/i, "https://$1");
    // До проверки "уже обработана": в базе ссылка лежит уже без меток.
    if (sourceConfig?.stripLinkQuery) item.link = item.link.replace(/[?#].*$/, "");
    sample.link = item.link.slice(0, 2048);
    const path = item.link.replace(/^https?:\/\/[^/]+/i, "").replace(/[?#].*$/, "");
    if (isAd(item.title, item.link) || sourceConfig?.adTitlePattern?.test(item.title) || sourceConfig?.adLinkPattern?.test(path)) return reject("advertising");
    if (sourceConfig?.skipLinkPattern?.test(path) || sourceConfig?.skipTitlePattern?.test(item.title)) return reject("excluded_format");
    if (excludesFeedCategory(sourceConfig, item.categories)) return reject("excluded_category");
    if (LIVE_BLOG_LINK_PATTERN.test(item.link) || DAILY_CARTOON_LINK_PATTERN.test(item.link)) return reject("excluded_format");
    if (!item.isoDate) return reject("invalid_date");
    if (!inFetchWindow(item.isoDate, now, scanHours)) return reject("outside_window");
    observe("eligible");
    return true;
  });
  const fresh = freshFirst(candidates, now);
  diagnostic.eligible = fresh.length;

  return { fresh, observations, repairLinks: [] as string[] };
}

export async function processSource(
  source: { id: number; name: string; rss_url: string },
  feedText: Promise<FeedResponse>,
  remaining: { count: number },
  diagnostic: SourceDiagnostic,
  previous: PreviousFetch | undefined,
  recoveryBudget: { count: number },
  progress: () => void = heartbeat,
  sourceRecoveryBudget: { count: number } = { count: 10 },
  prepared?: Awaited<ReturnType<typeof prepareSource>>
) {
  const sourceConfig = SOURCES.find(s => s.name === source.name);
  const contentSelector = sourceConfig?.contentSelector;
  const now = Date.now();
  const { fresh, observations, repairLinks } = prepared ?? await prepareSource(source, feedText, diagnostic, previous);
  if (prepared) console.log(`→ ${source.name}`);

  // Уже обработанные (или отброшенные, см. markSkipped) ссылки — одним
  // запросом на ленту: база в Ирландии, сбор — в США, и запрос на каждую
  // статью ленты стоил ~100 мс сети, около минуты на прогон.
  if (!fresh.length) return;
  const { rows: knownRows } = await pool.query<{ link: string }>(
    `SELECT link FROM articles WHERE link = ANY($1) UNION SELECT link FROM skipped_links WHERE link = ANY($1)
     AND NOT (reason = 'no_text' AND link = ANY($2::text[]))`,
    [fresh.map((item) => item.link), repairLinks]
  );
  // Сюда же — ссылки, взятые в работу в этом прогоне: одна статья иногда
  // стоит в ленте дважды.
  const known = new Set(knownRows.map((r) => r.link));
  diagnostic.snapshot = [...fresh.filter(item => !known.has(item.link)).slice(0, 10).map(item => ({
    title: item.title.slice(0, 200), link: item.link.slice(0, 2048), rawDate: item.pubDate?.slice(0, 100), date: item.isoDate, decision: "eligible",
  })), ...(diagnostic.snapshot ?? [])].slice(0, 10);
  const decision = (link: string, value: string) => {
    for (const entry of observations) if (entry.link === link) entry.decision = value;
    const sample = diagnostic.snapshot?.find(s => s.link === link);
    if (sample) sample.decision = value;
  };

  // Пока текущая статья проходит склейку и саммаризацию, читаем одну
  // следующую свежую страницу. Генерация и запись остаются последовательными.
  const fetchPage = (link: string) => fetchOgTags(link, contentSelector, sourceConfig?.gallery);
  let prefetchedPage: { link: string; response: Promise<OgTags> } | undefined;
  let pageFailureLogged = false;
  for (const [index, item] of fresh.entries()) {
    progress(); // "я жив и продвигаюсь" — см. src/lib/fetchLock.ts
    if (remaining.count <= 0) {
      diagnostic.deferred += fresh.slice(index).filter(i => !known.has(i.link)).length;
      diagnostic.retryNeeded ||= diagnostic.deferred > 0;
      console.log(`  лимит статей достигнут, пропускаем остальное`);
      return;
    }
    if (known.has(item.link)) { diagnostic.known++; decision(item.link, "known"); continue; }
    const recovery = !inFetchWindow(item.isoDate, now, 24) && FETCH_SINCE_DAYS === 0;
    if (recovery && !claimRecoverySlot(sourceRecoveryBudget, recoveryBudget)) {
      diagnostic.deferred++;
      diagnostic.retryNeeded = true;
      outcome(diagnostic, "recovery_limit");
      decision(item.link, "recovery_limit");
      continue;
    }
    if (recovery) diagnostic.windowHours = Math.max(diagnostic.windowHours, 72);
    const repairing = repairLinks.includes(item.link);
    if (repairing && !await claimContentRepair(item.link)) continue;
    diagnostic.attempted++;
    decision(item.link, "attempted");
    known.add(item.link);

    const rawSummary = item.contentSnippet ?? item.content ?? item.title;
    const feedFullHtml = cleanFeedMarkup(item["dc:content"] ?? item["content:encoded"] ??
      (sourceConfig?.feedDescriptionIsFull ? descriptionArticle(item.content) : undefined), item.link);
    const feedContent = feedFullHtml
      ? clipArticleText(stripFeedFooter(stripHtml(feedFullHtml), sourceConfig?.feedFooterPattern), MAX_ARTICLE_CHARS)
      : undefined;

    // Best-effort: некоторые издания (NYT, Telegraph) блокируют такие запросы
    // (Cloudflare-челлендж / собственная anti-bot защита) — тогда просто
    // остаёмся с сниппетом из RSS и без картинки, без ошибки для всей статьи.
    let fullDescription: string | undefined;
    let imageUrl: string | undefined;
    let gallery: string[] | undefined;
    let excerpt: string | undefined;
    let excerptOrigin: ContentOrigin = "rss";
    let pageExtraction: OgTags["extraction"];
    const cmsArticle = source.name === "Abduzeedo" ? cmsFeedArticle(item.content, item.link) : undefined;
    if (cmsArticle) {
      excerptOrigin = "rss_cms";
      excerpt = cmsArticle.excerpt;
      imageUrl = cmsArticle.image;
      gallery = cmsArticle.gallery?.length ? cmsArticle.gallery : undefined;
    } else if (sourceConfig?.skipArticlePage ||
      (sourceConfig?.feedDescriptionIsFull && sufficientFeedArticle(feedContent))) excerpt = feedContent;
    else try {
      const page = prefetchedPage?.link === item.link ? prefetchedPage.response : fetchPage(item.link);
      if (prefetchedPage?.link === item.link) prefetchedPage = undefined;
      const og = await page;
      // TIME иногда присылает кредит фотографа вместо заголовка RSS.
      if (source.name === "TIME" && og.headline && /(?:[—–\/-]|courtesy of)\s*Getty Images\s*$/i.test(item.title)) {
        item.title = stripExclusiveSuffix(og.headline);
      }
      pageExtraction = og.extraction;
      if (og.retrieval) console.log(`  резервный источник ${og.retrieval}: ${item.link}`);
      fullDescription = og.description;
      imageUrl = og.image;
      gallery = og.gallery?.length ? og.gallery : undefined;
      // Берём более длинный из двух источников контента, а не всегда
      // feedContent — у Wallpaper/Lifehacker/IGN content:encoded из RSS
      // содержит ПОЛНУЮ статью (страница слишком тяжёлая или не отдаёт
      // больше, см. Wallpaper — 1.6МБ, реальный текст был за пределами
      // считанного куска fetchHtmlChunk), но у Polygon (и потенциально
      // других WordPress-изданий) в content:encoded лежит только первый
      // общий абзац на пару сотен символов, а весь остальной текст — уже на
      // самой странице. Раньше жёсткий приоритет feedContent в таком случае
      // резал эмбеддинг до общей фразы без единого специфичного факта — из-за
      // этого две статьи об одном и том же кроссовере Kingdom Hearts x
      // Fortnite (GameSpot и Polygon) не склеились, хотя должны были.
      // Исключение — источники с preferFeedContent (Future plc): там RSS
      // отдаёт статью целиком и чисто, а страница длиннее только за счёт
      // мусора (биография автора, дисклеймер), см. src/config/sources.ts.
      if (sourceConfig?.preferFeedContent && feedContent &&
        (sufficientFeedArticle(feedContent) || !sufficientFeedArticle(og.excerpt))) excerpt = feedContent;
      else
        excerpt =
          (feedContent?.length ?? 0) >= (og.excerpt?.length ?? 0) ? feedContent ?? og.excerpt : og.excerpt;
      if (excerpt !== undefined && excerpt !== feedContent) excerptOrigin = "page";
    } catch (err) {
      diagnostic.pageErrors++;
      // страница недоступна боту — это ожидаемо для части источников
      excerpt = feedContent;
      // Причину пишем один раз на издание за прогон: без неё не отличить
      // блокировку от разового сбоя (так осталась без обложки первая статья
      // Abduzeedo), а у закрытых изданий вроде Bloomberg отказов десятки.
      if (!pageFailureLogged) {
        console.log(`  страница статьи не открылась: ${(err as Error).message}`);
        pageFailureLogged = true;
      }
    }
    if (!imageUrl) {
      const feedImage = extractFeedImage(item["media:content"]) ?? extractEnclosureImage(item.enclosure);
      // Guardian RSS отдаёт миниатюры шириной 140 px даже для больших фотографий.
      imageUrl = feedImage && sourceConfig?.gallery === "guardian" ? normalizeCover("guardian", feedImage) : feedImage;
    }

    // Галерея из самого RSS — для сайтов, чья страница закрыта от бота, но
    // RSS несёт фото статьи (GameSpot, см. GALLERY_SITES в src/lib/ogTags.ts).
    const gallerySite = sourceConfig?.gallery;
    if (gallerySite && galleryFromRss(gallerySite)) {
      const feedHtml = feedFullHtml ?? item.content;
      const firstFrame = feedHtml ? feedCover(feedHtml, item.link, gallerySite) : undefined;
      if (firstFrame) imageUrl = firstFrame;
      else if (imageUrl) imageUrl = normalizeCover(gallerySite, imageUrl);
      const feedGallery = feedHtml ? extractFeedGallery(feedHtml, item.link, gallerySite, imageUrl) : [];
      gallery = feedGallery.length ? feedGallery : undefined;
      // Обложка — анимированный GIF (у постов про анимацию и моушн-дизайн они
      // весят мегабайты), а у статьи есть обычные фото: обложкой становится
      // первое из них.
      const still = gallery?.find((url) => !isGif(url));
      if (imageUrl && isGif(imageUrl) && still) imageUrl = still;
    }
    // Обложку взять неоткуда (страница закрыта, в фиде её нет), а фото статьи
    // есть — обложкой становится первое из них.
    imageUrl ??= gallery?.[0];

    if (!prefetchedPage && remaining.count > 1 && !sourceConfig?.skipArticlePage &&
        !sourceConfig?.feedDescriptionIsFull && source.name !== "Abduzeedo") {
      const next = fresh.slice(index + 1).find(candidate => !known.has(candidate.link));
      if (next && !repairLinks.includes(next.link) && inFetchWindow(next.isoDate, now, 24)) {
        const response = fetchPage(next.link);
        // Отказ учитывается в обычном обработчике, когда очередь дойдёт до статьи.
        void response.catch(() => {});
        prefetchedPage = { link: next.link, response };
      }
    }

    // Эмбеддим оригинальный текст статьи (excerpt/fullDescription/rawSummary
    // по убыванию качества) ДО саммаризации — раньше порядок был обратным
    // (сначала саммаризация каждой статьи, потом кластеризация), из-за чего
    // на КАЖДУЮ статью кластера тратился отдельный вызов Gemini, хотя
    // getFeed.ts показывает только одно саммари на кластер — остальные
    // вызовы были чистой тратой квоты. Эмбеддинг — единственное, что нужно знать, чтобы
    // определить это ДО похода к Gemini, и он считается локально (см.
    // src/lib/embeddings.ts), без API и без затрат.
    //
    // Проверено эмпирически на реальных парах статей: по саммари разрыв между
    // настоящими дублями (0.81-0.88) и разными новостями на одну тему
    // (0.76-0.76) был почти нулевым — короткий пересказ теряет специфику, из-за
    // чего разные новости об одной теме (ИИ, Трамп, Ближний Восток) звучат
    // похоже. По оригинальному тексту разрыв кристально чистый: дубли
    // 0.79-0.85, разные новости 0.53-0.67 — короткое саммари для эмбеддинга не
    // используем.
    const embeddingContext = excerpt ?? fullDescription ?? rawSummary;
    const context = describeContext(embeddingContext, excerpt !== undefined ? excerptOrigin :
      fullDescription !== undefined ? "description" : "rss_snippet");
    recordExtraction(diagnostic, item.link, context, pageExtraction);
    const embedding = await embed(`${item.title}. ${embeddingContext}`);
    const vectorLiteral = toVectorLiteral(embedding);
    const titleVectorLiteral = toVectorLiteral(await embed(item.title));

    // Вставляем строку сразу, ДО саммаризации — ai_summary/ai_summary_more/
    // category (все NULLable, см. db/schema.sql) заполняются позже через
    // UPDATE, после того как ниже станет известно, новый это кластер или
    // статья приклеивается к существующему. Если саммаризация решит, что
    // статью вообще не нужно показывать (спорт, нет текста, упёрлись в квоту),
    // строка удаляется — см. DELETE ниже.
    //
    // ON CONFLICT DO NOTHING — не только защита от повторной обработки внутри
    // одного прогона (это уже покрыто проверкой exists выше), а именно от
    // гонки МЕЖДУ параллельными прогонами: если случайно запущены два
    // npm run fetch одновременно (реальный случай — один упал с
    // 23505/unique_violation на articles_link_key, когда второй успел
    // вставить ту же ссылку first), без ON CONFLICT это валит весь процесс
    // с необработанным исключением вместо того, чтобы просто пропустить уже
    // занятую кем-то статью.
    //
    // visible_at = NULL — статья скрыта из ленты до конца прогона, см.
    // revealBatch.
    const insert = await pool.query(
      `INSERT INTO articles (source_id, title, link, published_at, raw_summary, full_description, image_url, embedding, title_embedding, image_urls, visible_at,
         content_chars, content_origin, content_fingerprint, parser_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::vector, $9::vector, $10, NULL, $11, $12, $13, $14)
       ON CONFLICT (link) DO NOTHING
       RETURNING id`,
      [
        source.id,
        item.title,
        item.link,
        item.isoDate ?? null,
        rawSummary,
        fullDescription ?? null,
        imageUrl ?? null,
        vectorLiteral,
        titleVectorLiteral,
        gallery ?? null,
        context.chars, context.origin, context.fingerprint, context.version,
      ]
    );
    if (insert.rowCount === 0) { outcome(diagnostic, "concurrent_duplicate"); continue; }
    const newId = insert.rows[0].id;

    // Тот же инфоповод: строгий порог, короткое окно. Источник может быть
    // любым, включая тот же самый (напр. апдейт той же новости от одного
    // издания) — единственное, что важно, это что статьи описывают одно и то
    // же событие. windowHours фильтрует АНКЕР по его собственному created_at
    // относительно now() (а не относительно новой статьи) — то есть якорь
    // остаётся "открытым" для примагничивания новых статей все windowHours
    // часов после своего создания, при каждом отдельном прогоне фетча. С 48ч
    // получился реальный случай: статья The New Yorker "The Long Doomsday of
    // A.I." (кластер #461) собрала 13 совершенно разных статей за почти сутки
    // (Фукуяма, атаки на судей, архитектура и музыка — просто оказались
    // сравнимо "похожи" на эту конкретную статью по эмбеддингу, хотя тема
    // другая). Сократили окно до 12ч — этого достаточно, чтобы разные издания
    // склеились при отражении одного и того же события в течение дня, но
    // старый якорь перестаёт быть кандидатом для склейки с тем, что появилось
    // на следующий день. С 8 октября якорь остаётся кандидатом ещё 12 часов
    // (windowHours: 24), но после recentHours — только для статей других
    // изданий и по строгому правилу с опорой на заголовок, см. OLD_* в
    // src/lib/grouping.ts: об одном событии издания пишут с разницей и в
    // 13–24 часа.
    const { groupId: clusterId, matched: clusterMatched } = await findAndAssignGroup(
      newId,
      vectorLiteral,
      {
        windowHours: 24,
        recentHours: 12,
        threshold: DEDUPE_THRESHOLD,
        isThin: context.isThin,
        thinThreshold: THIN_DEDUPE_THRESHOLD,
        titleVector: titleVectorLiteral,
        titleThreshold: TITLE_DEDUPE_THRESHOLD,
        titleAssistThreshold: TITLE_ASSIST_THRESHOLD,
        titleAssistBodyThreshold: TITLE_ASSIST_BODY_THRESHOLD,
        title: item.title,
        sourceId: source.id,
        imageUrl: imageUrl ?? null,
      }
    );

    if (clusterMatched) {
      // Статья приклеилась к уже существующему инфоповоду — getFeed.ts
      // показывает одно саммари на кластер (главное + продолжение берутся
      // парой с одной статьи), а у кластера оно уже есть, так что обычно звать
      // Gemini бессмысленно. category наследуем от кластера напрямую (без
      // Gemini), а не оставляем NULL — иначе эта строка выпадала бы из ленты
      // при фильтре по конкретной категории (см. categoryClause в getFeed.ts,
      // фильтрует ДО группировки по cluster_id).
      const {
        rows: [{ category: inheritedCategory, needsMore }],
      } = await pool.query(
        `SELECT
           (SELECT category FROM articles WHERE cluster_id = $1 AND category IS NOT NULL ORDER BY created_at ASC LIMIT 1) AS category,
           NOT EXISTS(SELECT 1 FROM articles WHERE cluster_id = $1 AND ai_summary_more IS NOT NULL) AS "needsMore"`,
        [clusterId]
      );

      // Исключение: у кластера нет продолжения под кат (первым был тизер
      // вроде NYT/Bloomberg), а у этой статьи есть полный текст — тогда
      // саммари для неё всё же генерируем, и getFeed.ts покажет в карточке
      // именно эту пару главное+продолжение.
      let aiSummary: string | null = null;
      let aiSummaryMore: string | null = null;
      let summaryModel: SummaryModel | null = null;
      const detailContext = excerpt ?? fullDescription;
      if (needsMore && detailContext && detailContext.length >= MIN_DETAIL_CONTEXT_LENGTH) {
        try {
          const result = await summarizeArticle(item.title, { excerpt, description: fullDescription, rawSummary });
          if (result.more) ({ summary: aiSummary, more: aiSummaryMore, model: summaryModel } = result);
          overloadedInRow = 0;
          await sleep(REQUEST_INTERVAL_MS);
        } catch (err) {
          diagnostic.summaryErrors++;
          if (err instanceof SummaryQualityError) await recordSummaryFailure(diagnostic, item.link, item.title, err, "keep_cluster_summary");
          // Перегрузка — статья и так уже в кластере, просто без продолжения.
          if (err instanceof GeminiQuotaExhaustedError && !toleratesOverload(err)) {
            await pool.query("DELETE FROM articles WHERE id = $1", [newId]);
            throw err;
          }
          console.error(`  ошибка саммаризации: ${(err as Error).message}`);
        }
      }

      const updated = await pool.query(
        `UPDATE articles SET category = $1, ai_summary = $2, ai_summary_more = $3 WHERE id = $4`,
        [inheritedCategory, aiSummary, aiSummaryMore, newId]
      );

      if (updated.rowCount && summaryModel) {
        console.log("SUMMARY_SAVED " + JSON.stringify({ articleId: newId, clusterId, kind: "cluster_upgrade", ...summaryModel }));
      }

      console.log(`  + "${item.title.slice(0, 60)}..." → склеена с кластером #${clusterId}`);
      diagnostic.saved++;
      if (repairing) await resolveContentRepair(item.link);
      decision(item.link, "saved");
      if (recovery) diagnostic.recovered++;
      remaining.count -= 1;
      continue;
    }

    // Новый инфоповод (кластер = сама эта статья) — именно это саммари и
    // будет показано в ленте. Один запрос к Gemini: для полного текста сразу
    // главное + продолжение под кат, для тизера — только короткое (см.
    // summarizeArticle). Приоритет контекста: реальные абзацы статьи >
    // og:description (часто просто тизер без фактов) > сниппет из RSS — с
    // автоматическим откатом на более простой источник, если модель
    // сигналит NO_CONTENT. excerpt нигде не хранится — только временный
    // контекст для генерации, не для показа пользователю.
    let aiSummary: string;
    let summaryModel: SummaryModel | null;
    let titleRu: string | null;
    let aiSummaryMore: string | null;
    let category: string[] | null;
    try {
      ({ summary: aiSummary, more: aiSummaryMore, category, titleRu, model: summaryModel } = await summarizeArticle(item.title, {
        excerpt,
        description: fullDescription,
        rawSummary,
      }, true));
    } catch (err) {
      diagnostic.summaryErrors++;
      if (err instanceof SummaryQualityError) {
        await recordSummaryFailure(diagnostic, item.link, item.title, err, "skip_quality");
        await markSkipped(item.link, "summary_quality");
        if (repairing) await resolveContentRepair(item.link);
        await pool.query("DELETE FROM articles WHERE id = $1", [newId]);
        decision(item.link, "summary_quality");
        outcome(diagnostic, "summary_quality");
        continue;
      }
      diagnostic.retryNeeded = true;
      decision(item.link, "summary_error");
      // Лимиты исчерпаны везде (все ключи, все модели, см. gemini.ts) — дальше
      // пропускать статьи по одной бессмысленно, каждая следующая упрётся в ту
      // же стену. Останавливаем весь пайплайн, а не долбим исчерпанный лимит
      // до конца списка источников. Строку удаляем — иначе при следующем
      // прогоне проверка exists по link нашла бы её и молча пропустила бы
      // статью навсегда без summary. Исключение — перегрузка моделей при целых
      // лимитах (см. toleratesOverload): тогда пропускаем только эту статью.
      if (err instanceof GeminiQuotaExhaustedError) {
        await pool.query("DELETE FROM articles WHERE id = $1", [newId]);
        if (!toleratesOverload(err)) throw err;
        console.error(`  Gemini перегружен, статья пропущена до следующего прогона (${item.link})`);
        continue;
      }
      console.error(`  ошибка саммаризации: ${(err as Error).message}`);
      await pool.query("DELETE FROM articles WHERE id = $1", [newId]);
      continue;
    }

    overloadedInRow = 0;
    // Пауза между вызовами под лимит Gemini — см. REQUEST_INTERVAL_MS.
    await sleep(REQUEST_INTERVAL_MS);

    // Спортивные новости решили не показывать в ленте вообще — определить
    // это заранее по одному заголовку ненадёжно (в отличие от промокодов),
    // поэтому проверяем уже после того, как модель разметила тему в рамках
    // обычной саммаризации (не отдельный запрос, квота не тратится зря).
    if (category?.includes("sport")) {
      console.log(`  – "${item.title.slice(0, 60)}..." → спорт, пропущена`);
      await pool.query("DELETE FROM articles WHERE id = $1", [newId]);
      await markSkipped(item.link, "sport");
      if (repairing) await resolveContentRepair(item.link);
      outcome(diagnostic, "sport");
      decision(item.link, "sport");
      continue;
    }

    // Рекламу, которую не узнали шаблоны (см. src/lib/adFilter.ts), отмечает
    // модель тем же запросом — тегом shopping: подборки товаров, скидки, "где
    // купить".
    if (category?.includes("shopping")) {
      console.log(`  – "${item.title.slice(0, 60)}..." → реклама/шопинг, пропущена`);
      await pool.query("DELETE FROM articles WHERE id = $1", [newId]);
      await markSkipped(item.link, "shopping");
      if (repairing) await resolveContentRepair(item.link);
      outcome(diagnostic, "shopping");
      decision(item.link, "shopping");
      continue;
    }

    // summarizeArticle возвращает title как есть только в одном случае —
    // когда ни один источник контекста (текст статьи, og:description, RSS-
    // сниппет) не дал ни одного факта (см. return title в src/lib/summarizer.ts).
    // На практике это не столько ошибка саммаризации, сколько признак, что
    // самой статьи нет — картинка/карикатура без текста (характерно для
    // рубрики "Daily Cartoon" у The New Yorker) или сплошной live-блог без
    // связного текста. Такое не показываем — это не новость с картинкой, а
    // просто картинка.
    if (aiSummary === item.title) {
      console.log(`  – "${item.title.slice(0, 60)}..." → нет текста статьи, пропущена`);
      await pool.query("DELETE FROM articles WHERE id = $1", [newId]);
      const retryPending = await recordNoText(source, item);
      await markSkipped(item.link, "no_text");
      diagnostic.retryNeeded ||= retryPending;
      outcome(diagnostic, "no_text");
      decision(item.link, "no_text");
      continue;
    }

    const updated = await pool.query(
      `UPDATE articles SET ai_summary = $1, ai_summary_more = $2, category = $3, title_ru = $4 WHERE id = $5`,
      [aiSummary, aiSummaryMore, category, titleRu, newId]
    );

    if (updated.rowCount && summaryModel) {
      console.log("SUMMARY_SAVED " + JSON.stringify({ articleId: newId, clusterId, kind: "new_cluster", ...summaryModel }));
    }
    if (!titleRu) outcome(diagnostic, "title_pending");
    console.log(`  + "${item.title.slice(0, 60)}..." → новый кластер #${clusterId}`);
    diagnostic.saved++;
    if (repairing) await resolveContentRepair(item.link);
    decision(item.link, "saved");
    if (recovery) diagnostic.recovered++;
    remaining.count -= 1;
  }
}

// Удаляем кластер целиком, когда устарела самая СВЕЖАЯ его статья, а не
// каждую статью по отдельности: на первую статью кластера ссылаются
// cluster_id приклеенных к ней (FK без каскада), и поштучное удаление падало
// на внешнем ключе, как только первая статья старше RETENTION_DAYS, а
// приклеенная ещё нет — весь прогон завершался ошибкой и старое не удалялось
// вообще. В одном DELETE ключ проверяется в конце запроса, так что кластер
// уходит целиком без ошибки. Кластер живёт не дольше чем на 12 часов сверх
// срока — дольше статьи к нему не приклеиваются (см. windowHours выше).
// Строки без кластера — след прерванного прогона между INSERT и
// кластеризацией — удаляются по своей дате.
async function cleanupOld() {
  const res = await pool.query(
    `DELETE FROM articles
     WHERE cluster_id IN (
             SELECT cluster_id FROM articles
             GROUP BY cluster_id
             HAVING max(created_at) < now() - interval '${RETENTION_DAYS} days'
           )
        OR (cluster_id IS NULL AND created_at < now() - interval '${RETENTION_DAYS} days')`
  );
  if (res.rowCount) console.log(`Удалено старых записей: ${res.rowCount}`);
  // Ошибки качества держим минимум 7 дней, дольше автоматического окна 72 ч.
  await pool.query(`DELETE FROM skipped_links WHERE created_at < now() - interval '${RETENTION_DAYS} days'
    AND (reason <> 'summary_quality' OR created_at < now() - interval '7 days')`);

  // Следы оборванных прогонов: строка статьи вставляется до саммаризации, и
  // если прогон прервался посередине, кластер так и остаётся без единого
  // саммари (реальный случай — пустая карточка Polygon от 24 сентября). В
  // ленте такие не показываются (см. getFeed), здесь — удаляем. Через
  // ORPHAN_HOURS, а не сразу: моложе — это, скорее всего, статья, которую
  // прямо сейчас обрабатывает текущий прогон (он идёт меньше часа). Удалённая
  // статья, если она ещё в RSS и в окне FETCH_SINCE_DAYS, обработается
  // следующим прогоном заново.
  const orphans = await pool.query(
    `DELETE FROM articles
     WHERE cluster_id IN (
             SELECT cluster_id FROM articles
             WHERE cluster_id IS NOT NULL
             GROUP BY cluster_id
             HAVING bool_and(ai_summary IS NULL) AND max(created_at) < now() - interval '${ORPHAN_HOURS} hours'
           )
        OR (cluster_id IS NULL AND ai_summary IS NULL AND created_at < now() - interval '${ORPHAN_HOURS} hours')`
  );
  if (orphans.rowCount) console.log(`Удалено статей без саммари от оборванных прогонов: ${orphans.rowCount}`);

  // Отметки о прочитанном — после статей: карточки, у которой не осталось ни
  // одной статьи, в ленте уже нет, а отметка о ней копилась бы вечно (на 14
  // октября таких было 71%, DIS-56). Смотрим именно на cluster_id, а не на
  // возраст отметки: при ручной склейке карточек отметки переносятся на
  // объединённую, и живую карточку отметка не потеряет.
  const reads = await pool.query(
    `DELETE FROM article_reads r
     WHERE NOT EXISTS (SELECT 1 FROM articles a WHERE a.cluster_id = r.cluster_id)`
  );
  if (reads.rowCount) console.log(`Удалено отметок о прочитанном у удалённых карточек: ${reads.rowCount}`);

  const browsers = await cleanupBrowsers();
  if (browsers) console.log(`Удалено давно не заходивших браузеров: ${browsers}`);
}

// Отметка "уже смотрели и отбросили" — только для окончательных решений
// (спорт, нет текста), чтобы следующие прогоны не качали страницу и не звали
// Gemini заново. Временные сбои сети и квот не блокируем; исчерпание
// бюджета качества помечаем summary_quality, чтобы не повторять его вечно.
async function recordSummaryFailure(diagnostic: SourceDiagnostic, link: string, title: string, err: SummaryQualityError, action: string): Promise<void> {
  const failure = { link, attempts: err.attempts, reasons: err.reasons, action };
  console.error("SUMMARY_FAILED " + JSON.stringify({ sourceId: diagnostic.sourceId, ...failure }));
  // Полный журнал в stdout, ограниченный размер JSONB на один источник.
  diagnostic.summaryFailures ??= [];
  if (diagnostic.summaryFailures.length < 50) diagnostic.summaryFailures.push(failure);
  await queueSummaryAlert({ link, title, source: diagnostic.name }, err, action);
}

async function markSkipped(link: string, reason: "sport" | "shopping" | "no_text" | "summary_quality") {
  await pool.query("INSERT INTO skipped_links (link, reason) VALUES ($1, $2) ON CONFLICT (link) DO UPDATE SET reason = EXCLUDED.reason WHERE skipped_links.reason = 'no_text'", [
    link,
    reason,
  ]);
}

// Статьи прогона появляются в ленте одной пачкой, а не по одной каждые
// 10 секунд (DIS-25): иначе плашка "N Новых" у открытой ленты срабатывала бы
// заново каждую минуту все 3-8 минут, что идёт прогон. Статья вставляется
// скрытой. Открываем готовые кластеры одним запросом. Готовность наследуют
// дубли, которым своё саммари и перевод не нужны.
async function revealBatch() {
  const res = await pool.query(
    `UPDATE articles a SET visible_at = now()
     WHERE a.visible_at IS NULL AND EXISTS (
       SELECT 1 FROM articles member
       WHERE member.cluster_id = a.cluster_id
         AND NULLIF(btrim(member.title_ru), '') IS NOT NULL
         AND (member.ai_summary IS NOT NULL OR member.visible_at IS NOT NULL)
     ) AND EXISTS (
       SELECT 1 FROM articles member
       WHERE member.cluster_id = a.cluster_id AND member.ai_summary IS NOT NULL
     )`,
  );
  if (res.rowCount) console.log(`Показано в ленте: ${res.rowCount}`);
}

async function main() {
  // Проверка только читает схему; production-миграция выполняется отдельно.
  await pool.query("SELECT content_chars, content_origin, content_fingerprint, parser_version FROM articles LIMIT 0")
    .catch(err => { throw new Error("Нужна миграция db/content-quality.sql до запуска сбора", { cause: err }); });
  await pool.query("SELECT alert_queued_at FROM article_content_repairs LIMIT 0")
    .catch(err => { throw new Error("Нужна миграция db/content-repairs.sql до запуска сбора", { cause: err }); });
  // Проверка на уже запущенный прогон — см. src/lib/fetchLock.ts. Ждёт
  // завершения, если тот прогресс идёт нормально, либо останавливает его и
  // продолжает сама, если он завис (не подавал признаков жизни).
  await acquireLock();
  const runId = randomUUID();
  const diagnostics: SourceDiagnostic[] = [];
  let diagnosticsReady = false;
  let coverageReady = false;
  let titlesChecked = false;
  const publishBatch = async () => {
    if (!titlesChecked) {
      titlesChecked = true;
      await backfillArticleTitles().catch(err => {
        console.error(`TITLE_BACKFILL_ERROR: ${err.message}`);
      });
    }
    await revealBatch();
  };
  try {
    const previous = await initDiagnostics().then(state => { diagnosticsReady = true; return state; })
      .catch(err => { console.error(`Диагностика недоступна: ${(err as Error).message}`); return new Map<number, PreviousFetch>(); });
    // Прошлый прогон могли оборвать снаружи (таймаут джобы) — тогда его статьи
    // так и остались скрытыми.
    await revealBatch();
    // Каждый прогон начинает обход с другого издания (DIS-61): если квота
    // Gemini кончится посреди прогона, недополучат не всегда одни и те же
    // издания из конца списка. Сдвиг — по номеру получасового окна, без
    // хранимого состояния: старт проходит по всем 55 лентам изданий примерно
    // за сутки.
    const disabledSources = SOURCES.filter(source => source.fetchDisabled).map(source => source.name);
    const { rows: allSources } = await pool.query(
      "SELECT id, name, rss_url FROM sources WHERE name <> ALL($1::text[]) ORDER BY id",
      [disabledSources],
    );
    const shift = allSources.length ? Math.floor(Date.now() / (30 * 60_000)) % allSources.length : 0;
    const sources = { rows: [...allSources.slice(shift), ...allSources.slice(0, shift)] };
    // FETCH_SOURCES="Dezeen,Esquire" — ручной прогон только по перечисленным
    // изданиям (вместе с FETCH_SINCE_DAYS — догрузить прошлые дни у только что
    // добавленного источника, не трогая остальные). По расписанию не задаётся.
    const only = process.env.FETCH_SOURCES?.split(",").map((name) => name.trim()).filter(Boolean);
    const remaining = { count: Number(process.env.FETCH_LIMIT ?? Infinity) };
    const selected = sources.rows.filter((source) => !only?.length || only.includes(source.name));
    const feeds = prefetchFeeds(selected);
    coverageReady = await initCoverage().then(() => true).catch(err => {
      console.error(`COVERAGE_ERROR: ${err.message}`); return false;
    });
    const preparedSources = new Map<number, Awaited<ReturnType<typeof prepareSource>>>();
    const pendingRepairs = await loadContentRepairs(selected);
    const sourceDiagnostics = new Map<number, SourceDiagnostic>();
    for (const source of selected) {
      heartbeat();
      const d = diagnosticFor(source);
      sourceDiagnostics.set(source.id, d);
      const prepared = await prepareSource(source, feeds.get(source.rss_url)!, d, previous.get(source.id));
      for (const item of pendingRepairs.get(source.id) ?? []) {
        const config = SOURCES.find(s => s.name === source.name);
        const path = new URL(item.link).pathname;
        const excluded = isAd(item.title, item.link) || config?.adTitlePattern?.test(item.title) ||
          config?.adLinkPattern?.test(path) || config?.skipLinkPattern?.test(path) || config?.skipTitlePattern?.test(item.title) ||
          excludesFeedCategory(config, item.categories) ||
          LIVE_BLOG_LINK_PATTERN.test(item.link) || DAILY_CARTOON_LINK_PATTERN.test(item.link);
        if (excluded) { await resolveContentRepair(item.link); continue; }
        prepared.repairLinks.push(item.link);
        if (!prepared.fresh.some(i => i.link === item.link)) {
          prepared.fresh.push(item);
          prepared.observations.push({ link: item.link, title: item.title, publishedAt: item.isoDate ?? null, decision: "eligible", fromRepair: true });
          d.eligible++;
        }
      }
      preparedSources.set(source.id, prepared);
      if (coverageReady) await observeLinks(source.id, prepared.observations).catch(err => {
        console.error(`COVERAGE_ERROR: ${err.message}`);
      });
    }
    const recoveryBudget = { count: 50 };
    const recoveryByName = new Map<string, { count: number }>();
    for (const source of selected) {
      if (remaining.count <= 0) break;
      const d = sourceDiagnostics.get(source.id)!;
      const started = Date.now();
      let completed = false;
      const sourceRecoveryBudget = recoveryByName.get(source.name) ?? { count: 10 };
      recoveryByName.set(source.name, sourceRecoveryBudget);
      try {
        await processSource(source, feeds.get(source.rss_url)!, remaining, d, previous.get(source.id), recoveryBudget, heartbeat, sourceRecoveryBudget, preparedSources.get(source.id));
        completed = !d.feedError && remaining.count > 0;
      } catch (err) {
        d.retryNeeded = true;
        outcome(d, "interrupted");
        throw err;
      } finally {
        if (coverageReady) await completeCoverage(source.id, runId, preparedSources.get(source.id)!.observations, completed)
          .catch(err => console.error(`COVERAGE_ERROR: ${err.message}`));
        d.durationMs = Date.now() - started;
        // Снимок содержит только заголовки, ссылки, даты и решения; не тела
        // статей. Полные RSS не дублируются в каждом прогоне.
        if (!d.retryNeeded && !d.feedError && d.items > 0 && !d.outcomes.invalid_date && !(d.eligible > 0 && d.saved === 0 && d.known === 0)) delete d.snapshot;
        diagnostics.push(d);
        console.log(`SOURCE_DIAGNOSTIC ${JSON.stringify(d)}`);
      }
    }
    await publishBatch();
    // Треды (DIS-36): новые карточки раскладываются по тредам (показывает их
    // лента с THREADS_VIEW, см. src/lib/feed.ts). Только после показа пачки —
    // раскладка берёт видимые карточки. THREADS_SHADOW=0 отключает. Ошибка
    // раскладки не роняет прогон: статьи уже собраны и показаны, а
    // непроверенные карточки раскладка возьмёт в следующий раз.
    if (process.env.THREADS_SHADOW !== "0") {
      try {
        const t = await assignThreads({ sinceHours: 24 });
        console.log(
          `Треды: проверено ${t.checked}, присоединено ${t.joined}, новых тредов ${t.created}, слито ${t.merged}` +
            (t.stoppedByQuota ? " — остановлено: квота Gemini исчерпана" : "")
        );
      } catch (err) {
        console.error(`Треды: ошибка раскладки — ${(err as Error).message}`);
      }
    }
  } finally {
    const batchRevealed = await publishBatch().then(() => true, err => {
      console.error(`не удалось показать статьи: ${(err as Error).message}`);
      return false;
    });
    const coverageAlerts: CoverageAlert[] = [];
    const sendCoverageAlerts = batchRevealed && process.env.FETCH_COVERAGE_ALERTS === "1";
    if (coverageReady) await coverageReport(runId, coverageAlerts).then(async report => {
      console.log("COVERAGE_SHADOW " + JSON.stringify({ ...report, sendingEnabled: sendCoverageAlerts }));
      if (coverageAlerts.length) {
        console.log("COVERAGE_ALERT_CANDIDATES " + JSON.stringify({
          sendingEnabled: sendCoverageAlerts, count: coverageAlerts.length, examples: coverageAlerts.slice(0, 10),
        }));
        if (sendCoverageAlerts) await queueCoverageAlerts(coverageAlerts);
      }
    })
      .catch(err => console.error(`COVERAGE_ERROR: ${err.message}`));
    // До удаления семидневных статей сохраняем независимую историю объёмов.
    if (diagnosticsReady) await persistDiagnostics(runId, diagnostics, RETENTION_DAYS)
      .catch(err => console.error(`Не удалось сохранить диагностику: ${(err as Error).message}`));
    await flushSummaryAlerts(sendCoverageAlerts ? coverageAlerts : []).catch(() => console.error("SUMMARY_ALERT_ERROR: не удалось обработать очередь уведомлений"));
    // Чистка — и при остановке прогона посередине (исчерпана квота Gemini):
    // раньше она стояла после обхода и в таком прогоне не выполнялась.
    await cleanupOld().catch((err) => console.error(`не удалось удалить старое: ${(err as Error).message}`));
    // И при ошибке посреди прогона (исчерпана квота, упала сеть): то, что уже
    // обработано, должно попасть в ленту сейчас, а не через полчаса.
    await revealBatch().catch((err) => console.error(`не удалось показать статьи: ${(err as Error).message}`));
    await pool.end().catch(() => {});
    releaseLock();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((err) => {
  console.error(err);
  process.exit(1);
});
