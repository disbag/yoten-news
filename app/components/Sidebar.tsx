"use client";

import Link from "next/link";
import CategoryNav from "./CategoryNav";

export default function Sidebar({
  activeCategory,
}: {
  activeCategory?: string;
}) {
  return (
    <aside className="sidebar">
      <Link href="/" className="home-link" aria-label="Yoten — на главную">
        {/* eslint-disable-next-line @next/next/no-img-element -- статичный локальный SVG */}
        <img src="/logo-desktop.svg" alt="Yoten" className="logo theme-invert" />
      </Link>
      <div className="menu">
        <nav className="categories">
          <CategoryNav activeCategory={activeCategory} />
        </nav>
        <div className="account">
          <Link href="/sources">Источники</Link>
          <Link href="/settings">Настройки</Link>
        </div>
      </div>

      <style jsx>{`
        .sidebar {
          display: flex;
          flex-direction: column;
          gap: 20px;
          width: 240px;
          flex-shrink: 0;
          padding: 20px 0;
          /* Фиксируем при скролле страницы — обёртка .desktop-only растянута
             на всю высоту строки (см. .shell в globals.css), так что есть
             место "отлипнуть" и остаться в этой позиции. Без
             max-height/overflow-y на самом sticky-элементе: вложенный
             скролл-контейнер внутри sticky путал обработку wheel-событий
             браузером и дёргал скролл всей страницы — контент сайдбара и
             так короче типичной высоты вьюпорта. */
          position: sticky;
          top: 0;
        }
        .logo {
          /* logo-desktop.svg — отдельный ассет из Figma (нода "LOGO",
             16:2069), уже обрезанный под 96x55, а не тот же 150-ширинный
             логотип, пропорционально сжатый до 96px. Он и mobile-логотип
             (150 шириной, см. MobileChrome.tsx) — один и тот же рисунок:
             в 150-версии вокруг текста оставлены поля (~27px с каждой
             стороны) под мобильный ритм, а в 96-версии эти поля обрезаны
             клипом, а не сжаты — засечки и толщина штриха остаются
             исходного размера, просто без лишних пустых полей по бокам.
             Поэтому здесь фиксированные width/height 1:1 с viewBox, а не
             width + height:auto — это уже готовый под сайдбар кадр. */
          width: 96px;
          height: 55px;
          display: block;
        }
        .menu {
          display: flex;
          flex-direction: column;
          gap: 40px;
          padding: 0 16px;
        }
        .categories {
          display: flex;
          flex-direction: column;
          align-items: flex-start;
          text-align: left;
          gap: 12px;
          font-family: var(--font-news), -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          font-weight: 300;
          font-size: 18px;
        }
        .categories :global(a) {
          color: var(--text);
          text-decoration: none;
        }
        .categories :global(a.active) {
          color: var(--accent);
        }
        @media (hover: hover) and (pointer: fine) {
          .categories :global(a:hover) {
            color: var(--accent);
          }
        }
        .account {
          display: flex;
          flex-direction: column;
          align-items: flex-start;
          text-align: left;
          gap: 12px;
          font-family: var(--font-news), -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          font-weight: 300;
          font-size: 18px;
          color: var(--text);
        }
        .account :global(a) {
          color: inherit;
          text-decoration: none;
        }
        @media (hover: hover) and (pointer: fine) {
          .account :global(a:hover) {
            color: var(--accent);
          }
        }
      `}</style>
    </aside>
  );
}
