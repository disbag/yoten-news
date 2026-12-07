import * as cheerio from "cheerio";
import type { CheerioAPI, Cheerio } from "cheerio";
import type { AnyNode } from "domhandler";
import { BROWSER_USER_AGENT, sleep } from "./http.js";
import { cleanArticleDom, clipArticleText } from "./articleText.js";

const BROWSER_HEADERS = {
  "User-Agent": BROWSER_USER_AGENT,
  Accept: "text/html,application/xhtml+xml",
};

// og-теги в <head>, но реальный текст статьи — уже в <body>, поэтому читаем
// заметно больше, чем раньше (когда останавливались на </head>). Всё ещё со
// стримингом и лимитом байт, чтобы не тащить целиком тяжёлые страницы с кучей
// встроенного JS.
//
// Ретраи — та же причина, что и у fetchFeedText в fetchAndProcess.ts: Node/
// undici иногда ловит ConnectTimeoutError на TLS-хендшейке к отдельным CDN
// (Variety и, похоже, не только) при в остальном полностью доступном сайте.
// Без ретраев такая статья навсегда остаётся без full_description/image_url,
// хотя страница на самом деле открывается (реальный случай: горстка статей
// Variety/WaPo/TIME/IGN с NULL там, где остальные статьи того же издания
// нормально обработались).
//
// AbortSignal.timeout — у fetch() в Node нет дефолтного таймаута, а некоторые
// издания (реальный случай — The Washington Post) иногда просто держат
// соединение открытым, ничего не отдавая, вместо явной ошибки. Без таймаута
// это вешало весь пайплайн на десятки минут на одной статье, пока прогон не
// упирался в timeout-minutes джобы или пользователь не останавливал его
// вручную — retry (attempts) тут не спасает, если сам fetch не возвращает
// управление.
async function fetchHtmlChunk(url: string, maxBytes = 500_000, attempts = 3, headers = BROWSER_HEADERS): Promise<string> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      // Отказ в доступе (401/403 у Bloomberg, WSJ, NYT — платный доступ или
      // защита от ботов) на повторе не меняется, а два повтора с паузами
      // стоили ~3 с на каждую статью закрытого издания. Повторяем только
      // сетевые сбои и ответы 5xx/429. 202 — страница проверки на бота
      // (AWS WAF у InsideEVs с 23 октября 2026): раньше она разбиралась как
      // статья, и карточка выходила без текста со страницы и без фото.
      if (res.status === 202 || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        throw new Error(`Status ${res.status}`, { cause: "final" });
      }
      if (!res.ok || !res.body) throw new Error(`Status ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let html = "";
      let bytes = 0;

      while (bytes < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        html += decoder.decode(value, { stream: true });
      }
      reader.cancel().catch(() => {});
      return html;
    } catch (err) {
      if (attempt === attempts || (err as Error).cause === "final") throw err;
      await sleep(1000 * attempt);
    }
  }
  throw new Error("unreachable");
}

// Раньше вся эта логика была на regex по сырой HTML-строке — оказалось
// принципиально ненадёжно на реальных страницах: если где-то на странице
// встречается незакрытый/невалидно вложенный тег (частый случай в реальной
// вёрстке — сами браузеры и cheerio молча "чинят" это по правилам HTML5, а
// regex нет), совпадение может "съехать" и просто пропустить настоящий текст
// статьи, подставив вместо него мусор из другого места страницы. Конкретный
// случай: TIME100 Art — <p> с реальным текстом статьи никак не находился
// через regex `<p[^>]*>(.*?)<\/p>`, хотя текст был на странице (видно в
// браузере) — cheerio находит его с первого раза. Теперь везде работаем
// через нормальное дерево DOM.
function extractMetaContent($: CheerioAPI, name: string): string | undefined {
  const content =
    $(`meta[property="${name}"]`).attr("content") ?? $(`meta[name="${name}"]`).attr("content");
  return content?.trim() || undefined;
}

// Многие сайты (Wired, The New Yorker, The Verge — похоже, общий шаблон у
// Condé Nast/Vox Media) кладут ПОЛНЫЙ чистый текст статьи в JSON-LD-разметку
// (schema.org NewsArticle) — без единого тега и без навигационного мусора.
// Это надёжнее, чем парсить <p>, если поле есть — проверяем в первую очередь.
// На странице может быть несколько <script type="application/ld+json">
// (часто ещё Organization/BreadcrumbList рядом с NewsArticle) — проверяем
// все, берём первый, где реально нашлось articleBody.
// Порог "похоже на настоящее тело статьи, а не на дек/подзаголовок" — см.
// коммент у вызова ниже. Реальный случай: у Rolling Stone (Penske Media)
// articleBody в JSON-LD оказался вообще ОДНИМ предложением-деком (94
// символа: "The actress' death was ruled an accident caused by..."), а не
// полным текстом — при этом сам полный текст (~4650 символов) лежит
// обычными <p> прямо на странице, доступен без всякого бота-блока, просто
// extractArticleBodyFromJsonLd "успешно" находил короткий дек и им же
// останавливал каскад раньше, чем до этих <p> вообще доходило дело.
const MIN_JSONLD_BODY_LENGTH = 200;

// Блок "похожих материалов", вшитый прямо в articleBody (Motor1 —
// "More From BMW:", "Related Articles", "More EV News" и т.п.): заголовки
// чужих статей склеены в одну строку через длинные серии пробелов. Модель
// принимала их за подробности текущей новости. В обычном тексте 8+ пробелов
// подряд не бывает — проверено на JSON-LD всех изданий: строки убираются
// только у Motor1.
const LINK_LIST_LINE = /\S\s{8,}\S/;
function stripLinkListLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !LINK_LIST_LINE.test(line))
    .join("\n");
}

function extractArticleBodyFromJsonLd($: CheerioAPI): string | undefined {
  const scripts = $('script[type="application/ld+json"]').toArray();
  for (const el of scripts) {
    const raw = $(el).contents().text();
    try {
      const parsed = JSON.parse(raw);
      const candidates = Array.isArray(parsed) ? parsed : [parsed, ...(parsed?.["@graph"] ?? [])];
      for (const node of candidates) {
        if (
          typeof node?.articleBody === "string" &&
          node.articleBody.trim().length >= MIN_JSONLD_BODY_LENGTH
        ) {
          return stripLinkListLines(node.articleBody);
        }
      }
    } catch {
      // Не валидный/обрезанный по лимиту байт JSON — пропускаем этот блок.
    }
  }
  return undefined;
}

// HTML5 <article> — семантическая разметка самого тела статьи, отдельно от
// шапки/сайдбара/футера сайта (проверено на Eurogamer: единственный <article>
// на странице содержит ровно текст статьи, без общего меню и виджета
// "похожие статьи", которые сидят СНАРУЖИ этого тега). Не универсально: у
// некоторых сайтов (Polygon, 9to5Mac — оба проверены) <article> используется
// ещё и для карточек анонсов в списках похожих статей, поэтому тегов
// несколько и не любой из них — тело текущей статьи. Берём самый длинный по
// видимому тексту (эвристика: карточка-анонс в разы короче полноценной
// статьи) — это не идеально для таких сайтов, но не хуже, чем просто
// игнорировать <article> совсем: extractParagraphs ниже всё равно фильтрует
// результат теми же правилами длины/плотности пробелов, а если внутри
// выбранного блока ничего не прошло фильтр (как для 9to5Mac, где самый
// длинный <article> — это всё равно чужая карточка на пару строк), вызывающий
// код просто откатывается на поиск по всей странице.
function findLargestArticleScope($: CheerioAPI): Cheerio<AnyNode> | undefined {
  const articles = $("article").toArray();
  if (articles.length === 0) return undefined;
  const largest = articles
    .map((el) => $(el))
    .sort((a, b) => b.text().length - a.text().length)[0];
  return largest;
}

// Запасной вариант, если JSON-LD с текстом статьи не нашёлся (напр. TIME,
// WaPo, NYMag). Не для показа пользователю — только как более богатый
// контекст для AI-саммари: RSS/og:description часто дают лишь маркетинговый
// тизер без единого факта (см. README).
//
// Эвристика фильтрации мусора (меню, "Subscribe", хлебные крошки, пустые
// заглушки для комментариев и т.п., которые тоже сидят в <p>):
// 1. Схлопываем повторяющиеся пробелы/переносы в один — в неминифицированной
//    вёрстке пустые блоки-заглушки (напр. "Comment" с horizontal-отступами)
//    раздуты десятками символов чистого whitespace и без этого шага могли бы
//    пройти порог длины, притворяясь содержательным абзацем.
// 2. Настоящая проза — это склеенные без пробелов куски текста в навигации
//    отличаются заметно меньшей плотностью пробелов (проверено на реальных
//    страницах: реальный абзац — ~0.15 пробелов на символ, навигационный
//    мусор — ~0.09).
// Раньше здесь был ещё и верхний предел длины (900 символов) — вводился
// против "гигантских" <p> на 1400-1750+ символов, куда якобы вёрстка склеивала
// целиком меню и сайдбар. Убрали: то был артефакт СТАРОГО regex-парсинга
// (`html.matchAll(/<p[^>]*>(.*?)<\/p>/gs)`), а не реальная структура HTML —
// он "терял синхронизацию" на невалидно вложенных/незакрытых тегах где-то на
// странице и склеивал в один фиктивный "абзац" куски совершенно разных
// участков документа. С переходом на cheerio (настоящий DOM-парсер, разбирает
// вложенность по правилам HTML5) такого блока не находится ни на одном из
// проверенных сайтов — а лимит при этом резал настоящие длинные абзацы (TIME
// — 1245 символов, Polygon — 952), из-за чего для части статей терялся весь
// реальный текст.
// Сколько текста статьи отдаём модели. Саммари строится по статье целиком
// (главное + продолжение под кат "Читать"), поэтому берём её полностью, а не
// начало: 12 000 символов покрывают почти любую новость, это ~3-4 тыс.
// токенов — далеко от лимитов Gemini. На эмбеддинг не влияет: MiniLM всё
// равно читает только первые ~256 токенов.
export const MAX_ARTICLE_CHARS = 12_000;

// Абзацев — с запасом, но только внутри найденного блока статьи: в запасном
// режиме (абзацы по всей странице) дальше первых абзацев начинаются
// комментарии и анонсы соседних материалов, и они утекали бы в подробности.
function extractParagraphs($: CheerioAPI, scope: Cheerio<AnyNode> | undefined): string | undefined {
  const maxParagraphs = scope ? 40 : 10;
  const paragraphs = (scope ? scope.find("p") : $("p"))
    .toArray()
    .map((el) => $(el).text().replace(/\s+/g, " ").trim())
    .filter((text) => {
      if (text.length < 80) return false;
      const spaceRatio = (text.match(/ /g)?.length ?? 0) / text.length;
      return spaceRatio > 0.12;
    })
    .slice(0, maxParagraphs);

  if (paragraphs.length === 0) return undefined;
  return clipArticleText(paragraphs.join(" "), MAX_ARTICLE_CHARS);
}

// Ручной override на конкретное издание (см. contentSelector в
// src/config/sources.ts) — источник добавляет это в конфиг, только когда уже
// вручную проверил, что селектор однозначно ведёт к телу статьи на этом
// сайте. Селектор может указывать и на сами абзацы ("#project > p") — тогда
// берётся текст всех совпавших элементов подряд: у части сайтов в контейнере
// статьи вперемешку с абзацами лежат подписи к фото, реклама и "View gallery".
function extractBySelector($: CheerioAPI, selector: string): string | undefined {
  try {
    const text = $(selector)
      .toArray()
      .map((el) => $(el).text())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return text.length >= 80 ? clipArticleText(text, MAX_ARTICLE_CHARS) : undefined;
  } catch {
    return undefined;
  }
}

// Селектор картинок галереи — разный на разных CMS, см. GallerySite ниже.
// "hearst" (Motor Trend, Car and Driver): миниатюры отдельной подгалереи
// /photos с несколькими кадрами, каждая обёрнута в <a href="…/photos…">.
// Это НЕ виджет "похожие статьи" (те ведут на другой слаг совсем другой
// статьи) — проверено на реальных примерах: у Motor Trend ссылка "{путь
// статьи}/photos", у Car and Driver — "/photos/{id}/…-gallery/", в обоих
// случаях путь содержит "/photos".
// "futureplc" (Wallpaper, Creative Bloq — общий движок Future plc): фото
// статьи — обычные вставки
// figure.van-image-figure в #article-body; виджет-слайдер .inline-gallery
// есть лишь в части статей (раньше брали только его — и галерея была у 3 из
// 61 статьи). Один кадр встречается под разными URL размеров ({id}.jpg в
// теле, {id}-1280-80.jpg в слайдере, {id}-1415-80.jpg в og:image), слайдер
// к тому же кладёт картинки в DOM дважды — поэтому нормализация к одному
// размеру обязательна, иначе дедуп через Set не склеит дубли. 1280 —
// размер, который CDN отдаёт для любого кадра, в 3-10 раз легче оригинала.
// "condenast" (Condé Nast Traveler, GQ, Wired, The New Yorker, Pitchfork —
// общий движок): фото статьи — figure.AssetEmbedWrapper-*. Товары в
// подборках ("best moisturizers") лежат в других блоках (UnifiedProductCard,
// ProductSummaryAsset) и в селектор не попадают — подборки остаются с одной
// обложкой. Один кадр встречается с разной обрезкой/шириной в пути
// (/photos/{id}/16:9/w_1280,c_limit/… в og:image, /master/w_1600…/ в теле).
// "time" (TIME): фото статьи — <figure> внутри <main>; ссылки на другие
// материалы там без <figure>. В теле src с width=3840 — приводим к 1280.
// "motor1" (Motor1): виджет .msnt-photo-thumb-gallery с
// превью фотогалереи, привязанной к статье (полная — на отдельной странице
// /photos/{id}/…, там 20-40+ кадров; для карусели в ленте берём подборку из
// виджета — главный кадр и 6 превью). Он есть примерно у трети статей;
// обычные картинки в тексте — ссылки на другие статьи, их не берём.
// У главного кадра в src заглушка /images/static/16x9-tr.png, настоящий URL —
// в <source srcset>; превью — размер s5 (213px), поднимаем до s3 (1280x720).
// "polygon" (Polygon): фото статьи — div.body-img; карточки "читайте также"
// (.display-card) и аватары комментариев лежат вне него. CDN режет по ?w=:
// 1280 — ~45КБ вместо 4K-оригинала на ~750КБ.
// "gamespot" (GameSpot) — единственная галерея из RSS, а не со страницы:
// страница закрыта Cloudflare-проверкой от ботов (403), а RSS кладёт фото
// статьи прямо в <description> (?w=636) и обложку в media:content (?w=300 —
// мыльная в карточке). WordPress-CDN режет по ?w= — приводим всё к 1280.
// "dezeen", "designboom", "maxim", "monocle" — WordPress с полной статьёй в
// content:encoded: фото тела лежат прямо в RSS, как у GameSpot, страницу для
// них разбирать не нужно.
//  - Dezeen: фото тела (img.wp-image-N), вариант 1024px из srcset.
//  - designboom: кадры на www. и static. — один и тот же файл, приводим к
//    одному хосту; анимированные GIF по 1800px пропускаем.
//  - Maxim: кадры "-788xNNN" из тела; обложка — отдельная "Promo"-картинка.
//  - Monocle: CDN режет по ?w= — приводим к 1280.
// "artnewspaper" (The Art Newspaper): в RSS картинок нет, фото тела на
// странице — figure.w-full с cdn.sanity.io; первый кадр статьи
// (figure.max-w-col-3) совпадает с обложкой. Sanity режет по ?w=.
// "itsnicethat" (It's Nice That): фото тела — figure.p0.m0 внутри <article>,
// m.itsnicethat.com/original_images, размер задаётся ?class=wNNNN. og:image
// бывает общей заглушкой сайта (/images/social.jpg) — она в галерею не идёт.
//
// Издания о дизайне, добавленные в октябре 2026-го. Фото из RSS:
//  - "creativeboom" (Creative Boom): кадры media.creativeboom.com/…/conversions/
//    {hash}-medium.webp. Размеры у CDN фиксированные: medium — 1280x1600 и
//    0,5–1 МБ на кадр, small — 640x800 и 120–280 КБ; берём small и для обложки
//    тоже. Обложка — отдельный кадр, в теле статьи его нет.
//  - "hyperallergic" (Hyperallergic, Ghost): кадры storage.ghost.io/…/content/
//    images/…; Ghost режет по /size/wNNNN/ в пути, как в og:image, и умеет
//    отдавать WebP (/format/webp/) — PNG-обложка на 1,4 МБ так весит 150 КБ.
//    Первый кадр в RSS — тот же файл, что и обложка.
//  - "colossal" (Colossal, WordPress): кадры wp-content/uploads по 2000px и
//    250–800 КБ — берём из srcset вариант 1536px (~150 КБ); анимированные GIF
//    (у постов про анимацию они по несколько мегабайт) пропускаем. Первый
//    кадр в RSS — обложка, тот же файл, что в og:image.
//  - "designmilk" (Design Milk, WordPress): кадры design-milk.com/images/, из
//    srcset берём вариант 800px (у PNG-кадров варианты 1500px весили по
//    2,5–3,5 МБ). Первый кадр в RSS — обложка в размере
//    1500x1000 (~150–450 КБ), а в og:image лежит оригинал до 1,3 МБ, и по
//    адресу их не склеить — поэтому обложкой статьи становится кадр из RSS
//    (coverFromFirstFrame), а og:image не используется.
//  - "fastcompany" (Fast Company, раздел Co.Design): кадры на Cloudinary
//    (images.fastcompany.com/image/upload/{преобразования}/wp-cms-2/…);
//    og:image без ширины — 2480px и 1 МБ, приводим всё к JPEG шириной 1280
//    (PNG-схемы и GIF в исходном формате весили до 1 МБ).
// Фото со страницы статьи:
//  - "architectureau" (ArchitectureAU): слайды просмотрщика фото
//    .gallery-slides — все фото статьи; адрес в data-src (2400px, до 650 КБ),
//    варианты поменьше — в data-srcset. Один снимок в разных размерах лежит
//    под разными адресами, с og:image (638px) не склеить — обложку вперёд не
//    добавляем, первым идёт первый слайд.
//  - "designwanted" (DesignWanted, WordPress): слайдер .post-gallery в начале
//    статьи и фото-вставки figure.wp-block-image (ленивые, адрес в data-src).
//    Сайт отдаёт адреса картинок с http:// — приводим к https.
//  - "abduzeedo" (Abduzeedo): фото тела — все img внутри .article-body: у
//    части статей они обёрнуты в figure.image, у большинства лежат прямо в
//    теле. В src адрес их собственного ресайзера /api/img?url=…; берём сам
//    файл из параметра url (cms.abduzeedo.com/sites/default/files/originals/…),
//    картинки с чужих сайтов отбрасываем.
//  - "guardian" (The Guardian): главное фото статьи и фото-вставки тела
//    (ImageBlockElement); на страницах-галереях "in pictures" у figure нет
//    разметки блока — берём и их. Вставки других типов (подписка на рассылку,
//    ссылка на другую статью, видео) пропускаем. Картинки отдаёт их ресайзер
//    i.guim.co.uk/img/media/…: без подписи он отвечает только на наборы
//    параметров, которыми пользуется сам сайт ("width=N&dpr=1&s=none&crop=none"
//    и то же с "quality=45&dpr=2"), остальное — 401. Берём вариант сайта для
//    экранов высокой чёткости, width=500 при dpr=2: это 1000px по ширине,
//    45–200 КБ на кадр (при dpr=1 тот же размер весит 110–530 КБ). Узкие
//    полосы (в конце статей о путешествиях стоит баннер 6100x520) пропускаем
//    по размерам обрезки из адреса. og:image не используем вовсе — это
//    обрезка 1200x630 с плашкой логотипа: обложкой статьи становится первый
//    кадр страницы, главное фото (coverFromFirstFrame).
export type GallerySite =
  | "hollywoodreporter"
  | "hearst"
  | "futureplc"
  | "condenast"
  | "time"
  | "motor1"
  | "polygon"
  | "gamespot"
  | "dezeen"
  | "designboom"
  | "maxim"
  | "monocle"
  | "moscowtimes"
  | "artnewspaper"
  | "itsnicethat"
  | "creativeboom"
  | "hyperallergic"
  | "cultured"
  | "colossal"
  | "designmilk"
  | "fastcompany"
  | "architectureau"
  | "designwanted"
  | "designcollector"
  | "abduzeedo"
  | "guardian"
  | "flying"
  | "domino"
  | "remodelista"
  | "azure";

// С 21 октября 2026 Dezeen отдаёт картинки с static-2026.dezeen.com (раньше —
// static.dezeen.com), и галереи перестали собираться: правило принимало только
// старый адрес. Год в имени хоста, видимо, будет меняться.
//
// Издания, добавленные 26 октября 2026 (фото из RSS):
//  - "remodelista" (Remodelista и Gardenista — один издатель, один движок
//    WordPress): фото тела в RSS уже в размере 733 px (~100 КБ), с www. или
//    media. своего домена, у Gardenista бывают и кадры с remodelista.com.
//    og:image — оригинал того же снимка, поэтому обложка — первый кадр.
//  - "azure" (Azure): в src оригиналы 1600–1920 px — из srcset берём вариант
//    до 1280 px; обложка — первый кадр по той же причине.
const REMODELISTA_IMAGE_HOST = /^(?:www|media)\.(?:remodelista|gardenista)\.com$/;
const DEZEEN_IMAGE_HOST = /^static(?:-\d{4})?\.dezeen\.com$/;
const WALLPAPER_IMAGE_PATH =/^\/([A-Za-z0-9]+)(?:-\d+-\d+)?\.(jpe?g|png|webp)$/i;
const CONDENAST_IMAGE_PATH = /^\/photos\/([a-f0-9]+)\/[^/]+\/[^/]+\/([^/]+)$/i;
const MOTOR1_IMAGE_PATH = /^\/images\/mgl\/([A-Za-z0-9]+)\/s\d+\/([^/]+?)\.(?:jpe?g|webp|png)$/i;
const CREATIVEBOOM_IMAGE_PATH = /^(.*\/conversions\/[a-f0-9]+)-(?:thumb|small|medium|large)\.webp$/i;
// Всё, что стоит между /image/upload/ и путём файла, — преобразования Cloudinary.
const FASTCOMPANY_IMAGE_PATH = /^\/image\/upload\/(?:[^/]+\/)*?(wp-cms[^/]*\/.+)$/i;

// normalize возвращает null для картинок, которые не являются кадром
// галереи (заглушки lazy-load и т.п.) — они просто пропускаются.
// from — откуда брать разметку с фото: со страницы статьи (fetchOgTags) или
// из HTML самого RSS-элемента (extractFeedGallery).
const GALLERY_SITES: Record<
  GallerySite,
  {
    // Несколько селекторов — по порядку, берётся первый, который нашёл хоть
    // один кадр (у Hearst страница-галерея и обычная статья устроены по-разному).
    selector: string | string[];
    // size — width/height из атрибутов <img>, если они есть (у обложки их нет).
    normalize: (url: URL, size?: { width: number; height: number }) => URL | null;
    // Своё правило для обложки, когда она приходит не тем файлом, что кадры
    // галереи (см. normalizeCover). Без него к обложке применяется normalize.
    cover?: (url: URL) => URL | null;
    leadWithCover: boolean;
    from?: "page" | "rss";
    // Картинки подгружаются лениво: в src заглушка, настоящий адрес — в
    // data-src/data-srcset. Без флага эти атрибуты не читаются.
    lazy?: boolean;
    // Брать из srcset вариант не шире указанного (самый широкий из
    // подходящих), а не src: когда в src оригинал на сотни килобайт.
    srcsetMaxWidth?: number;
    // Обложкой статьи считать первый кадр из разметки, а не og:image — когда
    // это тот же снимок, но в облегчённом размере (Design Milk, см. feedCover)
    // или без плашки логотипа (The Guardian, см. fetchOgTags).
    coverFromFirstFrame?: boolean;
  }
> = {
  hollywoodreporter: {
    // Внутри paywall-обёртки также лежат карточки Related Stories.
    // Редакционные фото обычной статьи размечены как post-content-image.
    selector: ".a-content .pmc-paywall .post-content-image figure img",
    normalize: (url) => {
      if (url.protocol !== "https:" || url.hostname !== "www.hollywoodreporter.com"
        || !/^\/wp-content\/uploads\/.*\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return null;
      url.search = "?w=1280";
      return url;
    },
    leadWithCover: true,
    lazy: true,
  },
  hearst: {
    // Сначала — слайды самой галереи: у Car and Driver фотогалерея приходит в
    // RSS отдельной статьёй (/photos/…-gallery/), её кадры лежат в
    // .listicle-slides без ссылок. Ссылки на /photos на такой странице ведут
    // на ДРУГИЕ галереи (блок "ещё фото" внизу), и раньше их кадры — чужие
    // машины — попадали в карусель (реальный случай: Volvo EX60 13 октября
    // с фото Corvette, Infiniti и Chrysler). У обычной статьи слайдов нет —
    // тогда берём редакционные кадры из тела статьи. Related Stories тоже
    // лежит внутри .embed, но его миниатюры вложены в aside.
    selector: [".listicle-slides img",
      '.article-body .embed img[src*="hips.hearstapps.com"]:not(aside img), [data-nitrous-content-readable="true"] [data-component="ImageElement"] img:not(aside img)',
      '.article-body a[href*="/photos"] img:not(aside img)'],
    // Для новых встроенных кадров не скачиваем многомегабайтные оригиналы.
    normalize: (url) => {
      url.search = url.hostname === "hips.hearstapps.com" ? "?resize=1280:*" : "";
      return url;
    },
    leadWithCover: false,
  },
  futureplc: {
    selector: "#article-body figure.van-image-figure img, .inline-gallery img",
    normalize: (url) => {
      url.search = "";
      const match = url.pathname.match(WALLPAPER_IMAGE_PATH);
      if (match) url.pathname = `/${match[1]}-1280-80.${match[2]}`;
      return url;
    },
    // Фото в теле идут не с обложки — без этого первым кадром карточки
    // вместо привычной обложки статьи стало бы случайное первое фото.
    leadWithCover: true,
  },
  condenast: {
    selector: 'article figure[class*="AssetEmbedWrapper"] img, article figure[class*="GallerySlide"] img',
    normalize: (url) => {
      url.search = "";
      const match = url.pathname.match(CONDENAST_IMAGE_PATH);
      if (match) url.pathname = `/photos/${match[1]}/master/w_1280,c_limit/${match[2]}`;
      return url;
    },
    leadWithCover: true,
  },
  time: {
    selector: "main figure img",
    normalize: (url) => {
      url.search = url.hostname === "static.time.com" ? "?branch=production&width=1280&quality=75&auto=webp" : "";
      return url;
    },
    leadWithCover: true,
  },
  motor1: {
    // Редакционные фото внутри текста бывают и в статьях без виджета галереи.
    selector: [
      ".msnt-photo-thumb-gallery :is(img, source)",
      'article .postBody [data-widget="image"] :is(img, source)',
    ].join(", "),
    normalize: (url) => {
      if (url.hostname !== "cdn.motor1.com") return null;
      const match = url.pathname.match(MOTOR1_IMAGE_PATH);
      if (!match) return null;
      url.search = "";
      url.pathname = `/images/mgl/${match[1]}/s3/${match[2]}.jpg`;
      return url;
    },
    leadWithCover: true,
  },
  polygon: {
    selector: ".body-img img",
    normalize: (url) => {
      url.search = "?w=1280";
      return url;
    },
    leadWithCover: true,
  },
  gamespot: {
    selector: "img",
    // В RSS встречаются и чужие картинки (встраивания соцсетей и т.п.) —
    // берём только загрузки самого GameSpot.
    normalize: (url) => {
      if (!url.hostname.endsWith("gamespot.com") || !url.pathname.includes("/wp-content/uploads/")) return null;
      url.search = "?w=1280";
      return url;
    },
    leadWithCover: true,
    from: "rss",
  },
  dezeen: {
    // Фото тела — img с классом wp-image-N. Карусель .gallery-slider (до 47
    // кадров) и превью ссылок на другие статьи не берём.
    selector: 'img[class*="wp-image-"]',
    // С 21 октября 2026 варианта 852px нет: в srcset 300, 1024 и 1536px.
    srcsetMaxWidth: 1024,
    normalize: (url) => {
      if (!DEZEEN_IMAGE_HOST.test(url.hostname) || !url.pathname.startsWith("/uploads/")) return null;
      // Миниатюра без srcset (300px и меньше) в карусели выглядела бы мыльной.
      const size = url.pathname.match(/-(\d{2,4})x\d{2,4}(?:-\d+)?\.\w+$/);
      if (size && Number(size[1]) < 600) return null;
      url.search = "";
      return url;
    },
    // Страницы статей с 7 октября 2026 закрыты от бота (403), og:image взять
    // неоткуда. В <enclosure> фида лежит квадратная миниатюра 411x411 того же
    // файла, что стоял в og:image: убираем размер из имени — получаем его.
    cover: (url) => {
      if (!DEZEEN_IMAGE_HOST.test(url.hostname) || !url.pathname.startsWith("/uploads/")) return null;
      url.protocol = "https:";
      url.search = "";
      url.pathname = url.pathname.replace(/-\d{2,4}x\d{2,4}(\.\w+)$/, "$1");
      return url;
    },
    leadWithCover: true,
    from: "rss",
  },
  remodelista: {
    selector: "img",
    normalize: (url) => {
      if (!REMODELISTA_IMAGE_HOST.test(url.hostname) || !url.pathname.startsWith("/wp-content/uploads/")) return null;
      if (/\.gif$/i.test(url.pathname)) return null;
      url.protocol = "https:";
      url.search = "";
      return url;
    },
    leadWithCover: false,
    from: "rss",
    coverFromFirstFrame: true,
  },
  azure: {
    selector: "img",
    normalize: (url) => {
      if (url.hostname !== "www.azuremagazine.com" || !url.pathname.startsWith("/wp-content/uploads/")) return null;
      if (/\.gif$/i.test(url.pathname)) return null;
      url.search = "";
      return url;
    },
    leadWithCover: false,
    from: "rss",
    srcsetMaxWidth: 1280,
    coverFromFirstFrame: true,
  },
  designboom: {
    selector: "img",
    normalize: (url) => {
      if (!url.hostname.endsWith("designboom.com") || !/^\/(?:wp-content|twitterimages)\//.test(url.pathname)) return null;
      if (/\.gif$/i.test(url.pathname)) return null;
      url.hostname = "www.designboom.com";
      url.search = "";
      return url;
    },
    leadWithCover: true,
    from: "rss",
  },
  maxim: {
    selector: "img",
    normalize: (url) => {
      if (!url.hostname.endsWith("maxim.com") || !url.pathname.startsWith("/wp-content/uploads/")) return null;
      url.search = "";
      return url;
    },
    leadWithCover: true,
    from: "rss",
  },
  monocle: {
    selector: "img",
    normalize: (url) => {
      if (url.hostname !== "monocle.com" || !url.pathname.startsWith("/wp-content/uploads/")) return null;
      url.search = "?w=1280";
      return url;
    },
    // Обложка — отдельный файл "00THUMB-…" с тем же снимком, что и один из
    // кадров тела ("…_CROP"): с ней в карусели был бы повтор, а у колонок с
    // одной картинкой — "галерея" из двух одинаковых фото.
    leadWithCover: false,
    from: "rss",
  },
  artnewspaper: {
    selector: "figure.w-full img",
    normalize: (url) => {
      if (url.hostname !== "cdn.sanity.io") return null;
      url.search = "?w=1280&q=80&auto=format";
      return url;
    },
    leadWithCover: true,
  },
  itsnicethat: {
    selector: "article figure.p0.m0 img",
    normalize: (url) => {
      if (url.hostname !== "m.itsnicethat.com" || !url.pathname.startsWith("/original_images/")) return null;
      if (/\.gif$/i.test(url.pathname)) return null;
      url.search = "?class=w1080";
      return url;
    },
    leadWithCover: true,
  },
  creativeboom: {
    selector: "img",
    normalize: (url) => {
      if (url.hostname !== "media.creativeboom.com") return null;
      url.search = "";
      const match = url.pathname.match(CREATIVEBOOM_IMAGE_PATH);
      if (match) url.pathname = `${match[1]}-small.webp`;
      return url;
    },
    leadWithCover: true,
    from: "rss",
  },
  hyperallergic: {
    selector: "img",
    normalize: (url) => {
      if (!/^(?:storage\.ghost\.io|(?:www\.)?hyperallergic\.com)$/.test(url.hostname)) return null;
      if (!url.pathname.includes("/content/images/") || /\.gif$/i.test(url.pathname)) return null;
      url.search = "";
      url.pathname = url.pathname.replace(
        /\/content\/images\/(?:size\/w\d+\/)?(?:format\/\w+\/)?/,
        "/content/images/size/w1200/format/webp/"
      );
      return url;
    },
    leadWithCover: true,
    from: "rss",
  },
  colossal: {
    selector: "img",
    normalize: (url) => {
      if (!url.hostname.endsWith("thisiscolossal.com") || !url.pathname.startsWith("/wp-content/uploads/")) return null;
      if (/\.gif$/i.test(url.pathname)) return null;
      url.search = "";
      return url;
    },
    leadWithCover: true,
    from: "rss",
    srcsetMaxWidth: 1536,
  },
  designmilk: {
    selector: "img",
    normalize: (url) => {
      if (url.hostname !== "design-milk.com" || !url.pathname.startsWith("/images/")) return null;
      if (/\.gif$/i.test(url.pathname)) return null;
      url.search = "";
      return url;
    },
    leadWithCover: false,
    from: "rss",
    srcsetMaxWidth: 1024,
    coverFromFirstFrame: true,
  },
  fastcompany: {
    selector: "img",
    normalize: (url) => {
      if (url.hostname !== "images.fastcompany.com") return null;
      url.search = "";
      const match = url.pathname.match(FASTCOMPANY_IMAGE_PATH);
      if (match) url.pathname = `/image/upload/f_jpg,q_auto,c_fit,w_1280/${match[1]}`;
      return url;
    },
    leadWithCover: true,
    from: "rss",
  },
  architectureau: {
    selector: ".gallery-slides .slide img",
    normalize: (url) => {
      if (!/^media\d*\.architecturemedia\.net$/.test(url.hostname)) return null;
      if (!url.pathname.startsWith("/site_media/media/cache/")) return null;
      url.search = "";
      return url;
    },
    leadWithCover: false,
    lazy: true,
    srcsetMaxWidth: 1280,
  },
  designwanted: {
    selector: ".article-body figure.wp-block-image img, .col-center .post-gallery .swiper-slide img, .col-center figure.wp-block-image img",
    normalize: (url) => {
      if (!url.hostname.endsWith("designwanted.com") || !url.pathname.startsWith("/wp-content/uploads/")) return null;
      url.protocol = "https:";
      url.search = "";
      return url;
    },
    leadWithCover: true,
    lazy: true,
  },
  cultured: {
    selector: "img",
    srcsetMaxWidth: 1024,
    normalize: (url) => {
      const direct = url.hostname === "media.culturedmag.com" && url.pathname.startsWith("/uploads/");
      const proxied = /^i[0-3]\.wp\.com$/.test(url.hostname) && url.pathname.startsWith("/media.culturedmag.com/uploads/");
      return url.protocol === "https:" && (direct || proxied) ? url : null;
    },
    leadWithCover: false,
    coverFromFirstFrame: true,
    from: "rss",
  },
  abduzeedo: {
    selector: [".article-body img", "article .field--name-body img"],
    normalize: (url) => {
      let file = url;
      if (url.pathname === "/api/img") {
        const inner = url.searchParams.get("url");
        if (!inner) return null;
        file = new URL(inner);
      }
      if (file.hostname !== "cms.abduzeedo.com" || !file.pathname.startsWith("/sites/default/files/")) return null;
      file.search = "";
      return file;
    },
    leadWithCover: true,
  },
  guardian: {
    selector: 'figure:not([data-spacefinder-type]) img, figure[data-spacefinder-type$="ImageBlockElement"] img',
    normalize: (url) => {
      if (url.hostname !== "i.guim.co.uk" || !url.pathname.startsWith("/img/media/")) return null;
      // В адресе после идентификатора — обрезка "x_y_ширина_высота".
      const crop = url.pathname.match(/^\/img\/media\/[^/]+\/\d+_\d+_(\d+)_(\d+)\//);
      if (crop && Math.max(Number(crop[1]) / Number(crop[2]), Number(crop[2]) / Number(crop[1])) > 3) return null;
      url.search = "?width=500&quality=45&dpr=2&s=none&crop=none";
      return url;
    },
    leadWithCover: false,
    coverFromFirstFrame: true,
  },
  flying: {
    // FLYING (WordPress VIP): кадры — в тексте статьи в RSS. Оригиналы весят
    // 1,1–1,5 МБ, а ?w=1280 у их CDN — 140–210 КБ (проверено 20 октября). В
    // тексте бывает миниатюра обложки журнала (?w=222) — узкие картинки не
    // кадры. Правило применяется и к обложке (og:image — тоже оригинал).
    selector: "img",
    normalize: (url, size) => {
      if (!url.hostname.endsWith("flyingmag.com") || !url.pathname.startsWith("/wp-content/uploads/")) return null;
      if (/\.gif$/i.test(url.pathname)) return null;
      const width = Number(url.searchParams.get("w")) || size?.width;
      if (width && width < 600) return null;
      url.search = "?w=1280";
      return url;
    },
    leadWithCover: true,
    from: "rss",
  },
  moscowtimes: {
    selector: "article.article .article__body img",
    normalize: (url) => url.protocol === "https:" &&
      url.hostname === "static.themoscowtimes.com" && url.pathname.startsWith("/image/") ? url : null,
    leadWithCover: true,
    lazy: true,
  },
  designcollector: {
    // Берём фото из блоков Squarespace. Ссылки из встроенных видео
    // и соцсетей в галерею не попадают.
    selector: "img[data-image][src]",
    normalize: (url) => {
      if (url.protocol !== "https:" || url.hostname !== "images.squarespace-cdn.com" ||
        !url.pathname.startsWith("/content/v1/")) return null;
      url.search = "?format=1500w";
      return url;
    },
    leadWithCover: false,
    coverFromFirstFrame: true,
    from: "rss",
  },
  domino: {
    // Domino (WordPress VIP): кадры — в тексте статьи в RSS, уже с ?w=768.
    // Обложка (og:image) бывает анимированным GIF на 1,5 МБ, который CDN не
    // уменьшает, — поэтому обложка — первый кадр текста (JPEG, ?w=1280 —
    // проверено 20 октября).
    selector: "img",
    normalize: (url, size) => {
      if (!url.hostname.endsWith("domino.com") || !url.pathname.startsWith("/wp-content/uploads/")) return null;
      if (/\.gif$/i.test(url.pathname)) return null;
      const width = Number(url.searchParams.get("w")) || size?.width;
      if (width && width < 400) return null;
      url.search = "?quality=85&w=1280";
      return url;
    },
    leadWithCover: false,
    coverFromFirstFrame: true,
    from: "rss",
  },
};

// Адрес самого широкого варианта из srcset, который не шире maxWidth; если
// все шире — самого узкого. Запятые внутри адресов не поддерживаются (у
// сайтов, где это используется, их нет).
function pickFromSrcset(srcset: string | undefined, maxWidth: number): string | undefined {
  const variants = (srcset ?? "")
    .split(",")
    .map((part) => part.trim().split(/\s+/))
    .map(([url, descriptor]) => ({ url, width: Number(descriptor?.replace(/w$/, "")) }))
    .filter((variant) => variant.url && variant.width > 0);
  if (!variants.length) return undefined;
  const fitting = variants.filter((variant) => variant.width <= maxWidth);
  const best = fitting.length
    ? fitting.reduce((a, b) => (b.width > a.width ? b : a))
    : variants.reduce((a, b) => (b.width < a.width ? b : a));
  return best.url;
}

export function galleryFromRss(site: GallerySite | undefined): boolean {
  return site !== undefined && GALLERY_SITES[site].from === "rss";
}

// Галерея из HTML RSS-элемента (для сайтов с from: "rss", см. выше).
export function extractFeedGallery(html: string, baseUrl: string, site: GallerySite, cover?: string): string[] {
  return extractGallery(cheerio.load(html), baseUrl, site, cover);
}

// Та же нормализация к облегчённому размеру — для одиночной обложки статьи
// без галереи (у GameSpot обложка в RSS всего 300px).
export function normalizeCover(site: GallerySite, cover: string): string {
  try {
    const { cover: coverRule, normalize } = GALLERY_SITES[site];
    return (coverRule ?? normalize)(new URL(cover))?.toString() ?? cover;
  } catch {
    return cover;
  }
}

// Обложка из HTML RSS-элемента — первый кадр разметки; только для сайтов с
// coverFromFirstFrame, у остальных undefined (обложка — og:image).
export function feedCover(html: string, baseUrl: string, site: GallerySite): string | undefined {
  if (!GALLERY_SITES[site].coverFromFirstFrame) return undefined;
  return collectFrames(cheerio.load(html), baseUrl, site)[0];
}

function extractGallery($: CheerioAPI, baseUrl: string, site: GallerySite, cover?: string): string[] {
  const frames = collectFrames($, baseUrl, site, cover);
  // Одна обложка без единого фото из тела — это не галерея.
  return frames.length > 1 ? frames : [];
}

function hearstLeadImage($: CheerioAPI): string | undefined {
  return $('.article-container .content-lead-image img[src^="https://hips.hearstapps.com/"]').first().attr("src");
}

function collectFrames($: CheerioAPI, baseUrl: string, site: GallerySite, cover?: string): string[] {
  const { selector, normalize, leadWithCover, lazy, srcsetMaxWidth } = GALLERY_SITES[site];
  const urls = new Set<string>();
  const add = (src: string | undefined, size?: { width: number; height: number }): boolean => {
    if (!src) return false;
    try {
      const normalized = normalize(new URL(src, baseUrl), size);
      if (!normalized) return false;
      urls.add(normalized.toString());
      return true;
    } catch {
      return false; // невалидный/относительный мусор в src — пропускаем
    }
  };
  if (leadWithCover) add(cover);
  const collect = (sel: string) => {
    $(sel).each((_, el) => {
      // <source> и lazy-картинки с заглушкой в src держат настоящий URL в
      // srcset — берём его первый вариант, только если src ничего не дал.
      const width = Number($(el).attr("width"));
      const height = Number($(el).attr("height"));
      const size = width > 0 && height > 0 ? { width, height } : undefined;
      const srcset = $(el).attr("srcset") ?? (lazy ? $(el).attr("data-srcset") : undefined);
      if (srcsetMaxWidth && add(pickFromSrcset(srcset, srcsetMaxWidth), size)) return;
      if (add($(el).attr("src"), size)) return;
      if (lazy && add($(el).attr("data-src") ?? $(el).attr("data-lazy-src"), size)) return;
      add(srcset?.trim().split(",")[0]?.trim().split(/\s+/)[0], size);
    });
  };
  const before = urls.size;
  for (const sel of Array.isArray(selector) ? selector : [selector]) {
    collect(sel);
    if (urls.size > before) break;
  }
  if (site === "hearst" && urls.size > 0) {
    // Главное фото у Hearst находится перед article-body. Добавляем его
    // первым, сохраняя порядок остальных кадров и исключая повторы.
    // Если в шапке видео, og:image остаётся обложкой. Вместе с единственным
    // кадром из текста она позволяет сохранить оба редакционных изображения.
    const lead = hearstLeadImage($) ?? (urls.size === 1 ? cover : undefined);
    if (lead) {
      const frames = [...urls];
      urls.clear();
      add(lead);
      for (const frame of frames) urls.add(frame);
    }
  }
  return Array.from(urls);
}

export type OgTags = { headline?: string; description?: string; image?: string; excerpt?: string; gallery?: string[]; retrieval?: "abduzeedo-cms";
  extraction?: { method: "selector" | "jsonld" | "article" | "page" | "none"; selectorMiss: boolean; possibleTeaser: boolean } };

function editorialTextSelector(url: URL): string | undefined {
  const host = url.hostname.replace(/^www\./, "");
  const path = url.pathname;
  if (host === "hollywoodreporter.com" && path.startsWith("/gallery/")) {
    return ".pmc-fallback-list-item :is(h2,h3,p)";
  }
  if (host === "popularmechanics.com" || host === "goodhousekeeping.com") {
    return ".article-body-content > :is(p,h2,h3)";
  }
  if (host === "fortune.com") return "article.article-content > p, article.article-content > .paywall > :is(p,h2,h3)";
  if (host === "variety.com" || host === "rollingstone.com") {
    return "article .a-content .pmc-paywall > p, article .a-content.pmc-paywall > p, article .a-content .pmc-not-a-paywall > p, article .pmc-fallback-list-item :is(h2,h3,p)";
  }
  if (host === "cntraveler.com" && path.startsWith("/gallery/")) {
    return '[class*="GalleryPageTextBlock"] p, .gallery__slides__slide h3, .gallery__slides__slide [class*="UnifiedProductCardDescriptionWrapper"] p';
  }
  if (host === "newyorker.com" && path.startsWith("/culture/screening-room/")) {
    return "article .body__inner-container > p";
  }
  if (host === "nymag.com" && path.startsWith("/intelligencer/") && /live-updates/.test(path)) {
    return "article.article > section.body > .article-content > p, article.article .liveblog-update > .content > p";
  }
  return undefined;
}

export async function fetchOgTags(
  url: string,
  contentSelector?: string,
  gallery?: GallerySite
): Promise<OgTags> {
  // Источники с галереей (см. GALLERY_SITES) кладут её заметно дальше в
  // разметке, чем обычно нужно для og-тегов/текста: у Wallpaper фото тела
  // статьи идут с ~910КБ до ~1.01МБ при странице ~1.05-1.1МБ — прежний лимит
  // 1МБ срезал последние кадры. Читаем с запасом именно для них.
  const pageUrl = new URL(url);
  // Издание отвечает 403 на общий имитирующий браузер User-Agent и
  // принимает обычный запрос, который явно идентифицирует сборщик Yoten.
  const headers = /^(?:www\.)?(?:themoscowtimes|theguardian)\.com$/.test(pageUrl.hostname)
    ? { "User-Agent": "Yoten RSS Reader (+https://yoten.io/)", Accept: "text/html" }
    : BROWSER_HEADERS;
  const abduzeedo = ["abduzeedo.com", "www.abduzeedo.com"].includes(pageUrl.hostname) && gallery === "abduzeedo";
  const isPmcList = /^(?:www\.)?(?:variety\.com|hollywoodreporter\.com)$/.test(pageUrl.hostname)
    && pageUrl.pathname.startsWith("/lists/");
  try {
    const html = await fetchHtmlChunk(url, isPmcList || editorialTextSelector(pageUrl) || (gallery && !galleryFromRss(gallery))
      ? 1_500_000 : undefined, undefined, headers);
    if (abduzeedo && !extractBySelector(cheerio.load(html), ".article-body")) {
      throw new Error("Abduzeedo: отсутствует тело статьи");
    }
    return parseArticleHtml(html, url, contentSelector, gallery);
  } catch (primaryError) {
    if (!abduzeedo) throw primaryError;
    // Публичная Drupal CMS того же издания. Одна попытка, без перебора
    // прокси/зеркал и без смены канонической ссылки статьи в базе.
    const cms = new URL(url);
    cms.hostname = "cms.abduzeedo.com";
    cms.search = "";
    cms.hash = "";
    cms.pathname = cms.pathname.replace(/\/$/, "");
    try {
      const html = await fetchHtmlChunk(cms.href, 1_500_000, 1);
      if (!extractBySelector(cheerio.load(html), "article .field--name-body")) {
        throw new Error("CMS: отсутствует тело статьи");
      }
      return { ...parseArticleHtml(html, cms.href, "article .field--name-body", gallery), retrieval: "abduzeedo-cms" };
    } catch (fallbackError) {
      throw new Error(`Abduzeedo: ${(primaryError as Error).message}; CMS: ${(fallbackError as Error).message}`);
    }
  }
}

export function parseArticleHtml(html: string, url: string, contentSelector?: string, gallery?: GallerySite): OgTags {
  const $ = cheerio.load(html);
  let jsonLd = extractArticleBodyFromJsonLd($);
  const pageUrl = new URL(url);
  if (pageUrl.hostname.replace(/^www\./, "") === "caranddriver.com") {
    jsonLd = jsonLd?.replace(/➡\uFE0F?\s*Skip the lot\.[\s\S]*$/, "").trim();
  }
  const headline = gallery === "time" ? $("h1").first().text().trim() || extractMetaContent($, "og:title") : undefined;
  cleanArticleDom($, url);
  const articleScope = findLargestArticleScope($);
  // Порядок: ручной селектор источника (если задан и сработал) > JSON-LD
  // (самый чистый общий вариант, когда есть) > абзацы внутри <article>
  // (исключает общий сайдбар/меню сайта, если тег размечен как в Eurogamer) >
  // абзацы по всей странице (запасной вариант — для сайтов, где <article>
  // либо отсутствует, либо указывает не туда, см. коммент у
  // findLargestArticleScope).
  const formatSelector = editorialTextSelector(pageUrl);
  const formatText = formatSelector ? extractBySelector($, formatSelector) : undefined;
  const manual = formatText ?? (contentSelector ? extractBySelector($, contentSelector) : undefined);
  const articleText = articleScope ? extractParagraphs($, articleScope) : undefined;
  const excerpt = manual ?? (jsonLd ? clipArticleText(jsonLd, MAX_ARTICLE_CHARS) : undefined) ??
    articleText ?? extractParagraphs($, undefined);
  const method = manual ? "selector" : jsonLd ? "jsonld" : articleText ? "article" : excerpt ? "page" : "none";
  const ogImage = extractMetaContent($, "og:image");
  const pageSite = gallery && !galleryFromRss(gallery) ? gallery : undefined;
  // У Wallpaper og:image может быть кадром из середины статьи. Главное
  // фото страницы расположено перед телом, в отдельном editorial hero.
  const wallpaperHero = pageSite === "futureplc" && /^(www\.)?wallpaper\.com$/.test(new URL(url).hostname)
    ? $('.article-wrapper .image--hero > figure img[src^="https://cdn.mos.cms.futurecdn.net/"]').first().attr("src")
    : undefined;
  const cover = wallpaperHero ? normalizeCover("futureplc", wallpaperHero) : ogImage;
  const frames = pageSite ? collectFrames($, url, pageSite, cover) : undefined;
  // У сайтов с coverFromFirstFrame обложка — первый кадр страницы, даже когда
  // он один и галереи нет: у The Guardian og:image обрезан под соцсети и
  // несёт плашку логотипа, а главное фото статьи чистое.
  const image = (pageSite && GALLERY_SITES[pageSite].coverFromFirstFrame && frames?.[0]) ||
    (pageSite === "hearst" ? hearstLeadImage($) : undefined) || cover;
  return {
    headline,
    description: extractMetaContent($, "og:description"),
    image,
    excerpt,
    extraction: { method, selectorMiss: Boolean(contentSelector && !manual),
      possibleTeaser: method === "jsonld" && (jsonLd?.length ?? 0) < 1000 && (articleText?.length ?? 0) > (jsonLd?.length ?? 0) * 2 },
    // Одна обложка без единого фото из тела — это не галерея.
    gallery: frames && (frames.length > 1 ? frames : []),
  };
}
