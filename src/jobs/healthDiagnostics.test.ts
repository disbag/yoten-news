import assert from "node:assert/strict";
import test from "node:test";
import { reportChunks, sourceHealth } from "./healthDiagnostics.js";
import { diagnosticFor } from "./sourceDiagnostics.js";

function record(at: string) {
  return { ...diagnosticFor({ id: 1, name: "Издание", rss_url: "https://example.com/rss" }), at,
    items: 10, newestItemAt: "2026-10-30T20:00:00Z" };
}
test("тишина в рабочем RSS не создаёт оценку пропусков", () => {
  const result = sourceHealth([record("2026-11-02T11:00:00Z"), record("2026-11-02T11:30:00Z")]);
  assert.equal(result.problems.length, 0);
  assert.equal(result.notes.length, 0);
});
test("повторный отказ RSS и пустой RSS распознаются отдельно", () => {
  const records = [record("2026-11-02T11:00:00Z"), record("2026-11-02T11:30:00Z")];
  assert.match(sourceHealth(records.map(r => ({ ...r, feedError: "Status code 402" }))).problems[0], /RSS недоступен/);
  assert.match(sourceHealth(records.map(r => ({ ...r, items: 0 }))).problems[0], /пустую ленту/);
  assert.equal(sourceHealth([{ ...records[0], feedError: "timeout" }]).problems.length, 0);
});
test("ошибка обработчика отличается от плановой ограниченной догрузки", () => {
  const records = [record("2026-11-02T11:00:00Z"), record("2026-11-02T11:30:00Z")];
  const broken = records.map(r => ({ ...r, attempted: 2, summaryErrors: 2, retryNeeded: true }));
  assert.match(sourceHealth(broken).problems[0], /обработка не завершилась/);
  const bounded = records.map(r => ({ ...r, deferred: 4, retryNeeded: true }));
  assert.equal(sourceHealth(bounded).problems.length, 0);
  assert.match(sourceHealth(bounded).notes[0], /догрузку ожидают 4/);
});
test("сломанный дополнительный фид не маскируется исправным основным", () => {
  const records = [record("2026-11-02T11:00:00Z"), record("2026-11-02T11:30:00Z")];
  const result = sourceHealth([...records, ...records.map(r => ({ ...r, sourceId: 2, rssUrl: "https://example.com/books/rss", feedError: "403" }))]);
  assert.match(result.problems[0], /books\/rss/);
});
test("длинный отчёт разделяется между строками с сохранением HTML", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `• <b>Издание ${i}</b> — нет свежих публикаций &amp; ошибок`);
  const chunks = reportChunks(lines.join("\n"));
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(c => c.length <= 3800));
  assert.equal(chunks.join("\n"), lines.join("\n"));
});
