import assert from "node:assert/strict";
import test from "node:test";
import { parseTranslatedTitles, translatePendingTitles, validateTranslatedTitles } from "../lib/titleTranslation.js";

const originals = [{ id: 11, title: "Why does the sky look blue?" }, { id: 12, title: "Minecraft" }];

test("переводы связываются со статьями по id независимо от порядка ответа", () => {
  const result = [{ id: 12, title: "Minecraft" }, { id: 11, title: "Почему небо кажется голубым?" }];
  assert.deepEqual(parseTranslatedTitles(JSON.stringify(result), originals), result);
});

test("строчное начало русского заголовка исправляется, фирменный регистр сохраняется", () => {
  const result = [{ id: 11, title: "«ёлки» возвращаются в кино" }, { id: 12, title: "iPhone получает обновление" }];
  assert.deepEqual(parseTranslatedTitles(JSON.stringify(result), originals), [
    { id: 11, title: "«Ёлки» возвращаются в кино" }, result[1],
  ]);
});

test("ответ не сохраняется при пропуске, дублировании или подмене id", () => {
  const title = "Почему небо кажется голубым?";
  for (const ids of [[11], [11, 11], [11, 13]]) {
    assert.equal(parseTranslatedTitles(JSON.stringify(ids.map(id => ({ id, title }))), originals), null);
  }
});

test("обрыв JSON, пустой перевод и служебный ответ не принимаются", () => {
  assert.equal(parseTranslatedTitles('[{"id":11,"title":"Почему', originals), null);
  for (const title of ["  ", "NO_CONTENT", "Title\nMore text"]) {
    assert.equal(parseTranslatedTitles(JSON.stringify([{ id: 11, title }, originals[1]]), originals), null);
  }
});

test("русский заголовок с длинным перечнем исходных названий Apple принимается", () => {
  const originals = [{ id: 40182, title: "Apple releases macOS 27.2.1 Golden Gate, Tahoe 26.7.3 and Sequoia 15.8.3" }];
  const translated = [{ id: 40182, title: "Apple выпускает macOS 27.2.1 Golden Gate, Tahoe 26.7.3 и Sequoia 15.8.3" }];
  assert.deepEqual(parseTranslatedTitles(JSON.stringify(translated), originals), translated);
  assert.equal(parseTranslatedTitles(JSON.stringify(originals), originals), null);
});

test("латинские названия не разрешают оставлять основной текст на английском", () => {
  const originals = [{ id: 1, title: "Apple releases macOS Golden Gate with additional improvements and important security updates" }];
  for (const title of [
    "Apple выпускает macOS Golden Gate with additional improvements and important security updates",
    "Apple выпускает Unrelated Product Enterprise Architecture Management Platform",
  ]) {
    assert.equal(parseTranslatedTitles(JSON.stringify([{ id: 1, title }]), originals), null);
  }
});

test("диагностика различает JSON, структуру и идентификаторы", () => {
  assert.deepEqual(validateTranslatedTitles("[", originals).issues, ["title_translation:invalid_json"]);
  assert.deepEqual(validateTranslatedTitles("{}", originals).issues, ["title_translation:not_array"]);
  const result = validateTranslatedTitles(JSON.stringify([
    { id: 11, title: "Почему небо голубое?" }, { id: 11, title: "Дубликат" }, { id: 99, title: "Чужой" },
  ]), originals);
  assert.equal(result.titles, null);
  assert.deepEqual(result.issues, [
    "title_translation:count_mismatch", "title_translation:duplicate_id:id=11",
    "title_translation:unexpected_id:index=2", "title_translation:missing_id:id=12",
  ]);
});

test("диагностика указывает конкретный заголовок и дефект текста", () => {
  for (const [title, reason] of [
    ["", "empty"], [null, "not_string"], ["а".repeat(601), "too_long"],
    ["Привет\nмир", "control_characters"], ["NO_CONTENT", "no_content"],
    ["Why does the blue sky appear so bright during sunny summer days?", "language"],
  ]) {
    const result = validateTranslatedTitles(JSON.stringify([{ id: 11, title }, originals[1]]), originals);
    assert.equal(result.titles, null);
    assert.ok(result.issues.includes("title_translation:id=11:" + reason));
  }
});

test("снимает редакционную помету только в конце заголовка", () => {
  for (const [input, title] of [
    ["Премьера фильма (ЭКСКЛЮЗИВ)", "Премьера фильма"],
    ["Премьера фильма — (Exclusive)", "Премьера фильма"],
    ["Эксклюзив для кинотеатров", "Эксклюзив для кинотеатров"],
    ["Фильм «Эксклюзив» выходит в прокат", "Фильм «Эксклюзив» выходит в прокат"],
  ]) {
    assert.deepEqual(parseTranslatedTitles(JSON.stringify([{ id: 11, title: input }]), [originals[0]]), [{ id: 11, title }]);
  }
});

test("короткие английские заголовки отклоняются, названия произведений и моделей допустимы", () => {
  for (const text of [
    "The best Sunday roast in London", "How America broke the turkey",
    "All NoFlusher Tags In GTA 6", "29 Delicious Hanukkah Recipes for Every Course",
  ]) {
    assert.equal(parseTranslatedTitles(JSON.stringify([{ id: 11, title: text }]), [{ id: 11, title: text }]), null);
  }
  for (const title of ["2028 Porsche 718 EV", "«The Best of Me»", "you made me / skin on linen"]) {
    const item = { id: 11, title };
    assert.deepEqual(parseTranslatedTitles(JSON.stringify([item]), [item]), [item]);
  }
});

test("корректный перевод сохраняется сразу, а ошибочный повторяется не больше четырёх раз", async () => {
  const pitchfork = { id: 64762, title: "Concern and Simplicity Volume 1: Original Recordings, 1981–1986" };
  const good = { id: 11, title: "Почему небо кажется голубым?" };
  const sent: number[][] = [];
  const saved: (typeof good)[] = [];
  await assert.rejects(translatePendingTitles([pitchfork, originals[0]], async (pending, attempt) => {
    sent.push(pending.map(({ id }) => id));
    if (attempt === 1) return JSON.stringify([pitchfork, good]);
    assert.deepEqual(saved, [good]);
    return JSON.stringify([pitchfork]);
  }, async titles => { saved.push(...titles); }), /отклонено после 4 попыток/);
  assert.deepEqual(sent, [[64762, 11], [64762], [64762], [64762]]);
  assert.deepEqual(saved, [good]);
});

test("дублированный id проверяется повторно, уникальный корректный id сохраняется", async () => {
  const good = { id: 11, title: "Почему небо кажется голубым?" };
  const saved: number[] = [];
  await translatePendingTitles(originals, async (pending, attempt) => {
    if (attempt === 1) return JSON.stringify([good, good, originals[1]]);
    assert.deepEqual(saved, [12]);
    assert.deepEqual(pending, [originals[0]]);
    return JSON.stringify([good]);
  }, async titles => { saved.push(...titles.map(({ id }) => id)); });
  assert.deepEqual(saved, [12, 11]);
});
