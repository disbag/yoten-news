"use client";

import PublisherList from "./PublisherList";
import CategoryIcon from "./CategoryIcon";
import CategoryNav from "./CategoryNav";
import { useEffect, useState } from "react";
import type { SettingsGroup as Group } from "../../src/lib/sourcePrefs";
import { sourcePath } from "../../src/lib/sourceSlug";
import { SettingsGroup, SettingsRow } from "./SettingsRows";

// "Источники" — издания по группам с переключателем у каждого
// (макет DIS-28). Выключенные хранятся в базе под номером браузера, лента их
// прячет (см. getFeed в src/lib/feed.ts).
export default function SourcesSettings({ groups: initialGroups }: { groups: Group[] }) {
  const [webApp, setWebApp] = useState(false);
  const [showSources, setShowSources] = useState(true);
  useEffect(() => {
    const mode = window.matchMedia("(display-mode: standalone)");
    const sync = () => setWebApp(document.documentElement.hasAttribute("data-webapp"));
    sync();
    mode.addEventListener("change", sync);
    return () => mode.removeEventListener("change", sync);
  }, []);

  function selectTab(sources: boolean) {
    if (showSources === sources) return;
    setShowSources(sources);
    window.scrollTo(0, 0);
  }

  const [groups, setGroups] = useState(initialGroups);
  const [error, setError] = useState(false);

  function setEnabled(sourceId: number, enabled: boolean) {
    setGroups((prev) =>
      prev.map((group) => ({
        ...group,
        sources: group.sources.map((s) => (s.id === sourceId ? { ...s, enabled } : s)),
      }))
    );
  }

  // Переключаем сразу, не дожидаясь ответа, — при ошибке возвращаем назад.
  async function toggle(sourceId: number, enabled: boolean) {
    setEnabled(sourceId, enabled);
    setError(false);
    try {
      const res = await fetch("/api/settings/sources", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceId, enabled }),
      });
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      setEnabled(sourceId, !enabled);
      setError(true);
    }
  }

  return (
    <>
      <header className="directory-header">
        <h1>Источники</h1>
        <div className="app-segments" role="group" aria-label="Раздел источников">
          <button type="button" aria-pressed={showSources} onClick={() => selectTab(true)}>Источники</button>
          <button type="button" aria-pressed={!showSources} onClick={() => selectTab(false)}>Категории</button>
        </div>
      </header>
      {error && <p role="alert" className="error">Не удалось сохранить — попробуйте ещё раз</p>}
      {webApp ? (
        showSources ? (
          <PublisherList groups={groups} toggle={toggle} />
        ) : (
          <nav className="app-topics" aria-label="Категории новостей">
            <CategoryNav Icon={CategoryIcon} activeCategory="none" />
          </nav>
        )
      ) : (
        <>
          {/* Аккаунтов нет (DIS-65): всё привязано к куке этого браузера. */}
          <p className="note">Прочитанное и настройки хранятся в этом браузере.</p>
          {groups.map((group) => (
            <SettingsGroup key={group.label} title={group.label}>
              {group.sources.map((source) => (
                <SettingsRow
                  key={source.id}
                  role="switch"
                  label={source.name}
                  labelHref={sourcePath(source.name)}
                  checked={source.enabled}
                  onClick={() => toggle(source.id, !source.enabled)}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element -- статичный локальный SVG из макета */}
                  <img
                    src={source.enabled ? "/toggle-on.svg" : "/toggle-off.svg"}
                    alt=""
                    width={24}
                    height={24}
                    className="toggle theme-invert-toggle"
                  />
                </SettingsRow>
              ))}
            </SettingsGroup>
          ))}
        </>
      )}
      <style jsx>{`
        .note {
          margin: 0;
          font-size: 14px;
          color: var(--text-muted);
        }
        .error {
          margin: 0;
          font-size: 14px;
          color: var(--accent);
        }
        .toggle {
          display: block;
          flex-shrink: 0;
        }
      `}</style>
    </>
  );
}
