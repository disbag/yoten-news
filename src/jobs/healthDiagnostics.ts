import type { SourceDiagnostic } from "./sourceDiagnostics.js";

export function sourceHealth(records: SourceDiagnostic[]): { problems: string[]; notes: string[] } {
  const problems: string[] = [], notes: string[] = [];
  const feeds = new Map<number, SourceDiagnostic[]>();
  for (const d of records) feeds.set(d.sourceId, [...(feeds.get(d.sourceId) ?? []), d]);
  for (const rows of feeds.values()) {
    rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const last = rows.at(-1)!;
    const recent = rows.slice(-2);
    const label = feeds.size > 1 ? ` (${new URL(last.rssUrl).pathname})` : "";
    if (last.feedError) {
      if (recent.length === 2 && recent.every(r => r.feedError)) problems.push(`RSS недоступен${label}: ${last.feedError}`);
      else notes.push(`разовая ошибка RSS${label}: ${last.feedError}`);
      continue;
    }
    if (recent.length === 2 && recent.every(r => r.items === 0)) {
      problems.push(`RSS возвращает пустую ленту${label}`);
      continue;
    }
    if (last.outcomes.invalid_date) problems.push(`не распознаны даты у ${last.outcomes.invalid_date} элементов RSS${label}`);
    if (recent.length === 2 && recent.every(r => r.retryNeeded && r.attempted > 0 && r.saved === 0 && (r.summaryErrors > 0 || r.outcomes.interrupted))) {
      problems.push(`статьи получены, но обработка не завершилась${label}`);
    } else if (last.deferred) notes.push(`догрузку ожидают ${last.deferred} статей${label}`);
  }
  return { problems, notes };
}

// Разрывы только между строками, поэтому <b> и HTML-сущности не режутся.
export function reportChunks(text: string, limit = 3800): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const line of text.split("\n")) {
    if (line.length > limit) throw new Error("Строка отчёта превышает лимит Telegram");
    if (chunk && chunk.length + 1 + line.length > limit) { chunks.push(chunk); chunk = ""; }
    chunk += (chunk ? "\n" : "") + line;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}
