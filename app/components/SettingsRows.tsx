"use client";

import type { ReactNode } from "react";
import Link from "next/link";

// Общие элементы подразделов настроек: группа с заголовком и строка
// "название + переключатель справа" (по макету настройки ленты, DIS-28).
export function SettingsGroup({ title, children, role }: { title: string; children: ReactNode; role?: string }) {
  return (
    <section className="group" role={role} aria-label={role ? title : undefined}>
      <h2>{title}</h2>
      <div className="settings-items">{children}</div>
      <style jsx>{`
        .group {
          display: flex;
          flex-direction: column;
          gap: 14px;
        }
        h2 {
          margin: 0;
          font-weight: 300;
          font-size: 13px;
          line-height: 20px;
          text-transform: uppercase;
          color: var(--text-muted);
        }
      `}</style>
    </section>
  );
}

export function SettingsRow({
  label,
  labelHref,
  checked,
  role,
  onClick,
  children,
}: {
  label: string;
  labelHref?: string;
  checked: boolean;
  role: "switch" | "radio";
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <>
      {labelHref ? (
        <div className="row">
          <Link href={labelHref} prefetch={false} className="name-link">{label}</Link>
          <button type="button" role={role} aria-label={label} aria-checked={checked} className="toggle-button" onClick={onClick}>
            {children}
          </button>
        </div>
      ) : (
        <button type="button" role={role} aria-checked={checked} className="row" onClick={onClick}>
          <span className="name">{label}</span>
          {children}
        </button>
      )}
      <style jsx>{`
        .row {
          display: flex;
          align-items: center;
          gap: 10px;
          width: 100%;
          padding: 0;
          border: none;
          background: none;
          font: inherit;
          text-align: left;
        }
        button.row, .toggle-button {
          cursor: pointer;
        }
        .toggle-button {
          display: grid;
          place-items: center;
          margin-inline-start: auto;
          min-width: 24px;
          min-height: 24px;
          padding: 0;
          border: 0;
          background: none;
        }
        .name {
          flex: 1 0 0;
        }
        .name, .row :global(.name-link) {
          min-width: 0;
          font-size: 20px;
          color: var(--text-soft);
        }
        .row :global(.name-link:hover),
        .row :global(.name-link:focus-visible) {
          text-decoration: underline;
        }
      `}</style>
    </>
  );
}
