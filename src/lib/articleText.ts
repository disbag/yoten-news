import type { CheerioAPI } from "cheerio";

export function clipArticleText(text: string, limit = 12_000): string {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit);
  const end = [...prefix.matchAll(/[.!?]["”’')\]]*(?=\s|$)/g)].at(-1);
  if (end && end.index! >= limit * 0.65) return prefix.slice(0, end.index! + end[0].length).trim();
  const space = prefix.lastIndexOf(" ");
  return prefix.slice(0, space >= limit * 0.65 ? space : limit).trim();
}

// Fortune публикует несколько самостоятельных сюжетов по одному URL.
// Слаг указывает, какой из них редакция вынесла в заголовок.
function cleanFortuneDigest($: CheerioAPI, url: string): void {
  const marker = $("h3").filter((_, el) => $(el).text().trim().toUpperCase() === "ONE BIG THING").first();
  const body = marker.parent();
  if (!marker.length || !body.find("h3").toArray().some(el => $(el).text().trim().toUpperCase() === "MORE FROM FORTUNE")) return;
  body.children(".paywall").each((_, el) => { $(el).replaceWith($(el).contents()); });
  const slug = new Set((new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "").split("-"));
  const headings = body.children("h2").toArray().map(el => {
    const words = new Set($(el).text().toLowerCase().match(/[a-z]{4,}/g));
    return { el, score: [...words].filter(word => slug.has(word)).length };
  }).sort((a, b) => b.score - a.score);
  const best = headings[0];
  if (!best || best.score < 4 || best.score === headings[1]?.score) return;
  const section = $(best.el);
  const keep = section.nextUntil("h3").addBack().toArray();
  body.children().filter((_, el) => !keep.includes(el)).remove();
  body.children("div").filter((_, el) => $(el).text().trim() === "Recommended Video").remove();
  body.children("ul").filter((_, el) => {
    const links = $(el).find("a");
    return links.length > 0 && links.text().replace(/\s/g, "") === $(el).text().replace(/\s/g, "");
  }).remove();
}

// Вызывать после чтения JSON-LD: скрипт может содержать полезные данные,
// но его исходный код никогда не является прозой для модели.
export function cleanArticleDom($: CheerioAPI, url: string): void {
  $("script, style, noscript, template").remove();
  const host = new URL(url).hostname.replace(/^www\./, "");
  if (host === "themoscowtimes.com") $("article.article .article__body .reference").remove();
  if (host === "designwanted.com") $(".article-body .article-end").remove();
  if (host === "9to5mac.com") {
    $(".ad-disclaimer-container").remove();
    $(".post-content > div").each((_, el) => {
      if (/^You[’']re reading 9to5Mac\b/.test($(el).text().trim())) $(el).remove();
    });
    $(".post-content p").each((_, el) => {
      if (/^(?:9to5Mac is brought to you by\b|FTC:|Follow [^:]{1,80}:)/i.test($(el).text().trim())) $(el).remove();
    });
  }
  if (host === "newyorker.com" && /^\/magazine\/\d{4}\//.test(new URL(url).pathname)) {
    // Журнальные вставки имеют собственную карточку и ссылку на отдельную карикатуру.
    // Сохраняем рисунки в материалах о карикатурах и обычные редакционные иллюстрации.
    const headline = $("h1").first().text() || $('meta[property="og:title"]').attr("content") || "";
    if (!/\bcartoons?(?:ists?|ing)?\b/i.test(headline + " " + new URL(url).pathname)) {
      $('article .body__inner-container figure.asset-embed .responsive-cartoon a.responsive-cartoon__image-link').each((_, el) => {
        const href = $(el).attr("href") ?? "";
        if (/^(?:https:\/\/(?:www\.)?newyorker\.com)?\/cartoon\//i.test(href)) $(el).closest("figure").remove();
      });
    }
  }
  if (host === "fortune.com") cleanFortuneDigest($, url);
  if (host === "vulture.com") {
    $('article .related, article .terms-and-policy-wrapper, article [class*="newsletter-flex-text"]').remove();
    $('article .article-content p:has(a[href*="/promo/"][href*="newsletter"])').filter((_, el) =>
      /^sign up\b/i.test($(el).text().trim())
    ).remove();
  }
  if (host === "tvline.com") {
    $("article .news-article .columns-holder > p").filter((_, el) =>
      /^[^.!?]{1,250}\?\s*(?:Tell us below|Let us know in the comments(?: below)?)[!.]$/i.test($(el).text().trim())
    ).remove();
  }
  if (host === "theguardian.com") $('aside[aria-label="newsletter promotion"]').remove();
  if (host === "hyperallergic.com") {
    $("aside.content-cta").remove();
    $("p").filter((_, el) => /^Want to take part\? Check out our\s+submission guidelines/i.test($(el).text().trim())).remove();
  }
  if (host === "variety.com") {
    $(".vy-cx-page-content .article-tags, .vy-cx-page-content .o-comments-link").remove();
    $("p").filter((_, el) => /^(?:Oscar category page with rankings\s*>+$|Variety\s+Awards Circuit\s+section is the home for all awards news|This interview is part of Variety and CNN’s Actors on Actors series\. Watch the full video)/i.test($(el).text().trim())).remove();
  }
  if (host === "techcrunch.com") {
    $(".entry-content p").each((_, el) => {
      if (/^When you purchase through links in our articles\b/i.test($(el).text().trim())) $(el).remove();
    });
  }
  if (host === "remodelista.com" || host === "gardenista.com") {
    $("p, h2, h3").each((_, el) => {
      if (/^(?:See also|To continue this state of mind):?$/i.test($(el).text().trim())) {
        $(el).nextAll().remove();
        $(el).remove();
      }
    });
  }
  // Сохраняем границы блоков: <p>One.</p><p>Two.</p> не должно стать One.Two.
  $("p, h1, h2, h3, h4, li, blockquote, figcaption, tr, br").append("\n");
}
