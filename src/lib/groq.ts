import "dotenv/config";
import { SUMMARY_PROMPT } from "./prompt.js";
import { InvalidSummaryResponse } from "./summaryQuality.js";
import { sleep } from "./http.js";

// Запасной провайдер на случай, когда Gemini недоступен целиком (перегрузка
// всех моделей или исчерпанная квота на всех ключах) — см. summarize в
// src/lib/summarizer.ts. На бесплатном тарифе у Groq два лимита:
//  - в минуту (входные токены, ITPM ~7000): одна наша статья с промптом —
//    3-4 тыс. токенов, то есть примерно статья в 30 секунд. Упёрлись — Groq
//    сам говорит, сколько подождать ("try again in 6s"), ждём и повторяем;
//  - в сутки (запросы/токены, RPD/TPD): упёрлись — ждать бессмысленно,
//    бросаем GroqLimitError, и fetchAndProcess.ts останавливает прогон.
// Модель без режима рассуждений в ответе (проверено: <think> не выводит) и
// держит наш формат "ТЕМА: … / главное / === / продолжение".
const GROQ_MODEL = process.env.GROQ_MODEL ?? "qwen/qwen3.8-27b";
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_MINUTE_WAITS = 3;
const MAX_WAIT_MS = 65_000;
const MAX_RETRIES_5XX = 2;
// Текст статьи для Groq режем вдвое против Gemini (MAX_ARTICLE_CHARS = 12000
// в ogTags.ts): у бесплатного Groq суточный лимит — 200 тыс. токенов, и
// полная статья с промптом (~4 тыс. токенов) исчерпывала его примерно за 50
// статей (реальный случай — прогон остановился посреди дня затяжной
// перегрузки Gemini). С 6000 символов — ~2.5 тыс. токенов, то есть около
// 80 статей в сутки. Главное и продолжение под кат почти всегда
// собираются из первой половины статьи. Gemini получает текст целиком.
const MAX_INPUT_CHARS = 6000;

// Обрезка по границе предложения (или хотя бы слова), чтобы модель не
// получала оборванную на полуслове фразу.
function truncate(text: string): string {
  if (text.length <= MAX_INPUT_CHARS) return text;
  const cut = text.slice(0, MAX_INPUT_CHARS);
  const sentenceEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (sentenceEnd > MAX_INPUT_CHARS * 0.8) return cut.slice(0, sentenceEnd + 1);
  const space = cut.lastIndexOf(" ");
  return space > 0 ? cut.slice(0, space) : cut;
}

// "Limit 200000" + тип лимита из текста 429 — для понятного сообщения.
function describeDailyLimit(message: string): string {
  const limit = message.match(/Limit (\d+)/)?.[1];
  const amount = limit ? Number(limit).toLocaleString("ru-RU") + " " : "";
  if (/\(TPD\)|tokens per day/i.test(message)) return `суточный лимит ${amount}токенов израсходован`;
  if (/\(RPD\)|requests per day/i.test(message)) return `суточный лимит ${amount}запросов израсходован`;
  return `суточный лимит израсходован (${message.slice(0, 120)})`;
}

export class GroqLimitError extends Error {}
export class GroqRequestTooLargeError extends Error {}

export function hasGroqKey(): boolean {
  return Boolean(process.env.GROQ_API_KEY);
}

// "Please try again in 6.008s" / "in 1m26.4s" из текста ошибки или
// заголовок retry-after (секунды) — сколько ждать до освобождения лимита.
function waitMs(res: Response, message: string): number {
  const m = message.match(/try again in (?:(\d+)m)?([\d.]+)s/i);
  const fromMessage = m ? (Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000 : NaN;
  const retryAfter = res.headers.get("retry-after");
  const fromHeader = retryAfter?.trim() ? Number(retryAfter) * 1000 : NaN;
  const ms = Number.isFinite(fromMessage) ? fromMessage : Number.isFinite(fromHeader) ? fromHeader : 30_000;
  return ms + 500;
}

export async function summarize(
  title: string,
  rawSummary: string,
  systemPrompt: string = SUMMARY_PROMPT,
  reportModel?: (model: string, modelVersion?: string) => void,
): Promise<string> {
  const body = JSON.stringify({
    model: GROQ_MODEL,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: `Заголовок: ${title}\n\nТекст: ${truncate(rawSummary)}` },
    ],
    temperature: 0.3,
    // Тот же запас, что у Gemini (см. maxOutputTokens в gemini.ts).
    max_tokens: 1500,
  });

  let minuteWaits = 0;
  let serverErrors = 0;
  for (;;) {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (res.status === 413) {
      throw new GroqRequestTooLargeError("Groq: запрос слишком большой (HTTP 413); автоматический повтор остановлен");
    }
    if (res.status === 429) {
      const message: string = (await res.json().catch(() => ({})))?.error?.message ?? "";
      if (/request too large/i.test(message)) {
        const limit = message.match(/\bLimit\s+(\d+)/i)?.[1] ?? "unknown";
        const requested = message.match(/\bRequested\s+(\d+)/i)?.[1] ?? "unknown";
        const kind = message.match(/\((OTPM|ITPM|TPM|TPD|RPD)\)/i)?.[1] ?? "unknown";
        throw new GroqRequestTooLargeError(
          `Groq: запрос превышает лимит ${kind} (limit=${limit}, requested=${requested}); автоматический повтор остановлен`
        );
      }
      const wait = waitMs(res, message);
      if (/per day|\((?:RPD|TPD)\)/i.test(message)) {
        throw new GroqLimitError(describeDailyLimit(message));
      }
      if (wait > MAX_WAIT_MS) throw new Error("Groq: время ожидания временного лимита превышает бюджет запроса");
      if (minuteWaits >= MAX_MINUTE_WAITS) throw new Error(`Groq: минутный лимит не освободился (${message.slice(0, 160)})`);
      minuteWaits += 1;
      await sleep(wait);
      continue;
    }

    if (res.status >= 500 && serverErrors < MAX_RETRIES_5XX) {
      serverErrors += 1;
      await sleep(2000 * 2 ** serverErrors);
      continue;
    }

    if (!res.ok) throw new Error(`Groq error ${res.status}: ${(await res.text()).slice(0, 300)}`);

    const data = await res.json();
    if (data.choices?.[0]?.finish_reason !== "stop") throw new InvalidSummaryResponse(`groq_finish:${data.choices?.[0]?.finish_reason ?? "missing"}`);
    const text: string | undefined = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new InvalidSummaryResponse("groq_empty");
    reportModel?.(GROQ_MODEL, typeof data.model === "string" ? data.model : undefined);
    return text;
  }
}
