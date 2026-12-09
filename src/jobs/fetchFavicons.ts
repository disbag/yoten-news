import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { SOURCES } from "../config/sources.js";

// Иконки изданий для карточек — файлами в public/favicons (DIS-68). Раньше
// браузер читателя сам запрашивал их у Google (google.com/s2/favicons), и
// Google видел, кто читает ленту и какие в ней издания. Теперь иконки
// скачиваются один раз этим скриптом и лежат в репозитории, а сайт отдаёт их
// со своего домена. При добавлении издания: `npm run favicons` — докачает
// только недостающие (`--force` — перекачать все).
//
// Имя файла — хост главной страницы издания (homepageUrl в sources.ts, он же
// sources.homepage_url в базе), как его строит FeedCard.tsx. Google отдаёт
// иконку то в PNG, то в JPEG (TechCrunch, Fast Company…) — приводим всё к PNG,
// чтобы адрес у всех был одного вида. sharp ставится вместе с Next.js.
//
// Для шапки издания (48 CSS px) сохраняем до 192 px на сторону. Если
// Google отдаёт маленькую иконку, пробуем apple-touch-icon издателя.
// Не увеличиваем маленький растр и не заменяем более чёткий локальный файл.
// Перекачать отдельные издания: `npm run favicons --
// www.wired.com`. После скачивания — проверить иконку на тёмной теме (см.
// FAVICON_LIGHT_BACKING в src/config/faviconBacking.ts).
const DIR = path.join(process.cwd(), "public", "favicons");
const force = process.argv.includes("--force");
const only = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
// Иконки, собранные вручную, — --force их не трогает (только явный хост).
// Некоторые знаки взяты из логотипа или вписаны в круг вручную, например
// буква H из векторного логотипа House & Garden.
const MANUAL = new Set([
  "www.houseandgarden.co.uk",
  "culturedmag.com",
  "designcollector.net",
  "time.com",
  "www.dezeen.com",
  "www.empireonline.com",
  "www.eurogamer.net",
  "www.fastcompany.com",
  "www.motortrend.com",
  "www.pcgamer.com",
  "www.scientificamerican.com",
  "www.tvline.com",
  "www.wired.com",
]);
const RETINA_SIZE = 144;
const SIZE = 192;

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || !type.startsWith("image/")) throw new Error(`${res.status} ${type}`);
  return Buffer.from(await res.arrayBuffer());
}

async function main() {
  fs.mkdirSync(DIR, { recursive: true });
  const hosts = [...new Set(SOURCES.map((s) => new URL(s.homepageUrl).hostname))].sort();
  let fetched = 0;
  let failed = 0;
  for (const host of hosts) {
    const file = path.join(DIR, `${host}.png`);
    if (only.length ? !only.includes(host) : (!force || MANUAL.has(host)) && fs.existsSync(file)) continue;
    try {
      let icon = await loadIcon(`https://www.google.com/s2/favicons?domain=${host}&sz=256`);
      if (!icon || icon.side < RETINA_SIZE) {
        const publisher = await loadIcon(`https://${host}/apple-touch-icon.png`);
        if (publisher && (!icon || publisher.side > icon.side)) icon = publisher;
      }
      if (!icon) throw new Error("Нет доступной иконки");
      if (fs.existsSync(file)) {
        const current = await sharp(file).metadata();
        if (Math.min(current.width ?? 0, current.height ?? 0) > icon.side) continue;
      }
      const side = Math.min(SIZE, icon.side);
      await sharp(icon.image).resize(side, side, {
        fit: "contain",
        withoutEnlargement: true,
        background: "#00000000",
      }).png().toFile(file);
      fetched += 1;
    } catch (err) {
      failed += 1;
      console.error(`${host}: не удалось скачать иконку (${(err as Error).message})`);
    }
  }
  console.log(`Изданий: ${hosts.length}, скачано: ${fetched}, ошибок: ${failed}`);
}

async function loadIcon(url: string): Promise<{ image: Buffer; side: number } | undefined> {
  try {
    const image = await download(url);
    const { width, height } = await sharp(image).metadata();
    return width && height ? { image, side: Math.min(width, height) } : undefined;
  } catch {
    return undefined;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
