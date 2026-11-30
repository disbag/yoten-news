import assert from "node:assert/strict";
import test from "node:test";
import { extractCategory } from "../lib/prompt.js";
import { checkedSummary, InvalidSummaryResponse, SummaryQualityError, summaryQualityIssues } from "../lib/summaryQuality.js";
const isValidArticleSummary = (text: string, withMore: boolean) => summaryQualityIssues(text, withMore).length === 0;

test("обрывок из поста 38110 не принимается за саммари", () => {
  const result = extractCategory("ТЕМА: film\nНо");
  assert.equal(isValidArticleSummary(result.summary, false), false);
  assert.equal(isValidArticleSummary(result.summary, true), false);
  assert.equal(isValidArticleSummary("Но.", false), false);
  assert.equal(isValidArticleSummary("ТЕМА", false), false);
});

test("проверяются продолжение, разметка и обрыв до подрезания", () => {
  const lead = "Компания представила новую версию своего приложения.";
  for (const more of ["Но", "ТЕМА", "Текст статьи заканчивается прямо на", "This is a short summary.", "The company announced a new product for customers around the entire world.", "Компанія оголосила нові зміни у своїй стратегії."]) {
    assert.equal(isValidArticleSummary(`${lead}\n===\n${more}`, true), false);
  }
  for (const text of ["===", "ТЕМА: science", `${lead} Но`, `${lead}\n===\n`, "Извините, я не могу составить пересказ этого материала."]) {
    assert.equal(isValidArticleSummary(extractCategory(text).summary, true), false);
  }
  assert.equal(isValidArticleSummary('Компания представила новую игру «Вперёд»', false), false);
  assert.equal(isValidArticleSummary('Компания представила новую игру «Вперёд».', false), true);
  assert.equal(isValidArticleSummary("Извините, но придется один день поговорить о политике.", false), true);
});

test("общий бюджет не сбрасывается при смене контекста, последняя попытка четвёртая", async () => {
  const budget = { attempts: 0, reasons: [] as string[] };
  await checkedSummary(async () => "NO_CONTENT", text => summaryQualityIssues(text, false), budget);
  const attempts: number[] = [];
  await assert.rejects(checkedSummary(async attempt => { attempts.push(attempt); return "Но"; }, text => summaryQualityIssues(text, false), budget),
    (err: unknown) => err instanceof SummaryQualityError && err.attempts === 4 && err.reasons.includes("lead:too_short"));
  assert.deepEqual(attempts, [2, 3, 4]);
  await assert.rejects(checkedSummary(async () => { assert.fail("лимит исчерпан"); }, () => [], budget), SummaryQualityError);
});

test("ошибка структуры API ограничена бюджетом, исправленный ответ принимается", async () => {
  let calls = 0;
  const text = "Компания представила новую версию своего приложения.";
  assert.equal(await checkedSummary(async () => {
    if (++calls === 1) throw new InvalidSummaryResponse("gemini_finish:MAX_TOKENS");
    return text;
  }, t => summaryQualityIssues(t, false), { attempts: 0, reasons: [] }), text);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(checkedSummary(async () => { calls++; throw new InvalidSummaryResponse("empty"); }, () => [], { attempts: 0, reasons: [] }), SummaryQualityError);
  assert.equal(calls, 4);
});

test("сетевая ошибка не объявляется дефектом качества и не запускает цикл качества", async () => {
  let calls = 0;
  const error = new Error("network unavailable");
  await assert.rejects(checkedSummary(async () => { calls++; throw error; }, () => [], { attempts: 0, reasons: [] }), err => err === error);
  assert.equal(calls, 1);
});
test("подробности не маскируют оборванное главное", () => {
  assert.equal(isValidArticleSummary("Но\n===\nМартин Макдона снял фильм о поездке двух агентов ЦРУ по Чили.", true), false);
});
test("принимаются законченный короткий пересказ и сигнал отсутствия контента", () => {
  assert.equal(isValidArticleSummary("Мартин Макдона снял фильм о поездке двух агентов ЦРУ по Чили.", false), true);
  assert.equal(isValidArticleSummary("NO_CONTENT", false), true);
  assert.equal(isValidArticleSummary("NO_CONTENT", true), true);
});

test("заголовок в ответе саммаризации отделяется от текста и темы", async () => {
  const { parseArticleResponse } = await import("../lib/summarizer.js");
  const lead = "Компания представила новую версию своего приложения.";
  const more = "В приложении появилась поддержка нескольких языков.";
  const body = `ТЕМА: technology\n${lead}\n===\n${more}`;
  const original = "Company launches its new app (EXCLUSIVE)";
  const result = parseArticleResponse(`ЗАГОЛОВОК: компания обновила приложение (ЭКСКЛЮЗИВ)\n${body}`, original);
  assert.deepEqual(result, { titleRu: "Компания обновила приложение", summary: `${lead}\n===\n${more}`, category: ["technology"] });
  assert.deepEqual(parseArticleResponse(`ЗАГОЛОВОК: Company launches its new application worldwide\n${body}`, original), { ...result, titleRu: null });
  assert.deepEqual(parseArticleResponse(body, original), { ...result, titleRu: null });
  assert.equal(parseArticleResponse("NO_CONTENT", original).titleRu, null);
  assert.ok(summaryQualityIssues(`${lead}\nЗАГОЛОВОК: Компания обновила приложение.`, false).includes("lead:markup"));
});

test("запрос новой карточки получает заголовок и пересказ за один вызов модели", async t => {
  const { summarizeArticle } = await import("../lib/summarizer.js");
  const { default: fs } = await import("node:fs");
  t.mock.method(fs, "writeFileSync", () => {});
  const previousKey = process.env.GEMINI_API_KEYS;
  const previousModels = process.env.GEMINI_MODELS;
  process.env.GEMINI_API_KEYS = "fake-key-for-test";
  process.env.GEMINI_MODELS = "gemini-test-lite";
  const fetchMock = t.mock.method(globalThis, "fetch", async () => Response.json({
    modelVersion: "gemini-test-lite-001",
    candidates: [{ finishReason: "STOP", content: { parts: [{
      text: "ЗАГОЛОВОК: Компания обновила приложение\nТЕМА: technology\nКомпания представила новую версию своего приложения.",
    }] } }],
  }));
  try {
    assert.deepEqual(await summarizeArticle("Company updates the app", { rawSummary: "The company released an update today." }, true), {
      titleRu: "Компания обновила приложение",
      summary: "Компания представила новую версию своего приложения.",
      more: null,
      category: ["technology"],
      model: { provider: "gemini", model: "gemini-test-lite", modelVersion: "gemini-test-lite-001" },
    });
    assert.equal(fetchMock.mock.callCount(), 1);
    let attempt = 0;
    fetchMock.mock.mockImplementation(async () => {
      const rejected = ++attempt === 1;
      return Response.json({
        modelVersion: rejected ? "rejected-version" : "accepted-version",
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: rejected ? "Но" : "Компания представила новую версию своего приложения." }] } }],
      });
    });
    const retried = await summarizeArticle("Company updates the app", { rawSummary: "The company released an update today." });
    assert.equal(attempt, 2);
    assert.equal(retried.model?.modelVersion, "accepted-version");
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = previousKey;
    if (previousModels === undefined) delete process.env.GEMINI_MODELS;
    else process.env.GEMINI_MODELS = previousModels;
  }
});

test("болгарские главное, продолжение и заголовок Monocle не проходят контроль языка", async () => {
  const { parseArticleResponse } = await import("../lib/summarizer.js");
  const { threadQualityIssues } = await import("../lib/threadQuality.js");
  const title = "С Испания с Педро Санчес ли приключи, или е готова за крайната десница?";
  const lead = "Премиерът на Испания Педро Санчес е изправен пред несигурно политическо бъдеще заради разследвания за корупция срещу негови колеги.";
  const more = "През мандата на Санчес бяха приети закони за евтаназията. Неговите опоненти критикуват позицията спрямо НАТО.";
  const original = "Has Spain had enough of Sánchez – or is it ready for the far right?";
  assert.equal(parseArticleResponse(`ЗАГОЛОВОК: ${title}\nТЕМА: politics\n${lead}`, original).titleRu, null);
  assert.deepEqual(summaryQualityIssues(`${lead}\n===\n${more}`, true), ["lead:language", "more:language"]);
  assert.deepEqual(threadQualityIssues(`ТРЕД: 1\nНОВОЕ: ${more}`, 1), ["lead:language"]);
  assert.deepEqual(summaryQualityIssues("В Москве представили фильм «Какво ще стане». На премьере выступил режиссёр.", false), []);
});

test("повреждённые слова проверяются в заголовке, главном, продолжении и треде", async () => {
  const { checkTranslatedTitle } = await import("../lib/titleTranslation.js");
  const { threadQualityIssues } = await import("../lib/threadQuality.js");
  const lead = "Владелец доставил машину в мастерскую.";
  assert.deepEqual(checkTranslatedTitle("Я ненавиделю Amazon", "I hate Amazon"), { title: "Я ненавижу Amazon", issues: [] });
  assert.deepEqual(checkTranslatedTitle("На складе осталось 68 бочрез", "68 drums remain").issues, ["damaged_word:бочрез"]);
  for (const [sentence, issue] of [
    ["На складе хранилось несколько бочрез.", "damaged_word:бочрез"],
    ["Для перевозки потребовалась помощь грузоника.", "damaged_word:грузоника"],
    ["Водитель вызвал гру�овик на помощь.", "replacement_character"],
    ["Водитель вызвал гру\u200Bзовик на помощь.", "invisible_in_word"],
  ]) {
    assert.deepEqual(summaryQualityIssues(sentence, false), ["lead:" + issue]);
    assert.deepEqual(summaryQualityIssues(lead + "\n===\n" + sentence, true), ["more:" + issue]);
    assert.deepEqual(threadQualityIssues("ТРЕД: 1\nНОВОЕ: " + sentence, 1), ["lead:" + issue]);
  }
  assert.deepEqual(checkTranslatedTitle("Я люблю свой Kindle и ненавижу Amazon", "I love my Kindle. I hate Amazon.").issues, []);
  assert.deepEqual(summaryQualityIssues("С помощью грузовика перевезли несколько бочек.", false), []);
});
