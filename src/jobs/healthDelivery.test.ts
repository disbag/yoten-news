import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deliverHealthReport, finishHealthReport } from "./healthDelivery.js";

async function simulate(results: (Response | Error)[], text = "Отчёт") {
  const messages: string[] = [];
  const delays: number[] = [];
  const warnings: string[] = [];
  const delivered = await deliverHealthReport(text, "secret", "chat", async (_, init) => {
    messages.push(JSON.parse(String(init?.body)).text);
    const result = results.shift();
    if (!result || result instanceof Error) throw result;
    return result;
  }, async ms => { delays.push(ms); }, message => warnings.push(message));
  return { delivered, messages, delays, warnings };
}

test("после сетевой ошибки и 503 третья попытка проходит", async () => {
  const r = await simulate([new Error("secret"), new Response("", { status: 503 }), Response.json({ ok: true })]);
  assert.equal(r.delivered, true);
  assert.deepEqual(r.delays, [3000, 10000]);
  assert.equal(r.messages.length, 3);
  assert.doesNotMatch(r.warnings.join(" "), /secret/);
});

test("нет подтверждения — три попытки, предупреждение и нет отметки об отправке", async t => {
  const dir = await mkdtemp(join(tmpdir(), "yoten-health-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = join(dir, "sent");
  const r = await simulate([Response.json({ ok: false }), new Error("timeout"), new Error("timeout")]);
  assert.equal(r.delivered, false);
  assert.equal(r.messages.length, 3);
  assert.deepEqual(r.delays, [3000, 10000]);
  assert.match(r.warnings.at(-1)!, /::warning::.*3\/3/);
  await finishHealthReport(r.delivered, true, marker);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  await assert.rejects(finishHealthReport(false, false, marker), /Telegram/);
  await finishHealthReport(true, true, marker);
  assert.ok(Date.parse(await readFile(marker, "utf8")));
});

test("429 — ждём retry_after и повторяем только вторую часть", async () => {
  const first = "А".repeat(3800);
  const r = await simulate([Response.json({ ok: true }),
    Response.json({ parameters: { retry_after: 12 } }, { status: 429 }),
    Response.json({ ok: true })], first + "\nБ");
  assert.deepEqual(r.messages, [first, "Б", "Б"]);
  assert.deepEqual(r.delays, [12000]);
  assert.equal(r.delivered, true);
});

test("длительное ограничение Telegram не задерживает сбор", async () => {
  const r = await simulate([Response.json({ parameters: { retry_after: 120 } }, { status: 429 })]);
  assert.equal(r.delivered, false);
  assert.deepEqual(r.delays, []);
});
