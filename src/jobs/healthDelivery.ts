import { writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { reportChunks } from "./healthDiagnostics.js";

const pauses = [3000, 10000];

// Повторяем только часть отчёта, для которой нет подтверждения Telegram.
export async function deliverHealthReport(
  text: string, token: string, chat: string,
  request = fetch, wait: (ms: number) => Promise<void> = sleep, warn = console.warn,
): Promise<boolean> {
  const chunks = reportChunks(text);
  for (const [index, chunk] of chunks.entries()) {
    for (let attempt = 0; ; attempt++) {
      let delay = pauses[attempt] ?? 0;
      let reason = "сетевая ошибка или тайм-аут";
      try {
        const response = await request(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify({ chat_id: chat, text: chunk, parse_mode: "HTML", disable_web_page_preview: true }),
        });
        const body = await response.json().catch(() => null) as {
          ok?: boolean; parameters?: { retry_after?: number };
        } | null;
        if (response.ok && body?.ok === true) break;
        reason = `HTTP ${response.status}, нет подтверждения`;
        const retryAfter = body?.parameters?.retry_after;
        if (response.status === 429 && typeof retryAfter === "number") {
          delay = Math.max(delay, retryAfter * 1000);
        }
      } catch {
        // URL в исключении может содержать токен бота.
      }
      const message = `Telegram, часть ${index + 1}/${chunks.length}, попытка ${attempt + 1}/3 — ${reason}`;
      if (attempt >= pauses.length || delay > 60000) {
        warn(`::warning::${message}. Отчёт не доставлен полностью.`);
        return false;
      }
      warn(`${message}. Повтор через ${delay / 1000} с.`);
      await wait(delay);
    }
  }
  return chunks.length > 0;
}

// Только плановый запуск смягчает ошибку доставки. Сбои при подготовке
// отчёта и записи отметки по-прежнему видны в статусе workflow.
export async function finishHealthReport(delivered: boolean, scheduled: boolean, marker = ".health-report-sent") {
  if (!delivered) {
    if (!scheduled) throw new Error("Telegram не подтвердил доставку отчёта");
    return;
  }
  if (scheduled) await writeFile(marker, new Date().toISOString());
  console.log("Telegram подтвердил доставку отчёта");
}
