import Link from "next/link";
import { FAVICON_LIGHT_BACKING } from "../../src/config/faviconBacking";
import type { SettingsGroup } from "../../src/lib/sourcePrefs";
import { sourcePath } from "../../src/lib/sourceSlug";
import styles from "./PublisherList.module.css";

export default function PublisherList({ groups, toggle }: {
  groups: SettingsGroup[];
  toggle: (id: number, enabled: boolean) => void;
}) {
  return (
    <ul className={styles.list} aria-label="Издания">
      {groups.flatMap(group => group.sources).map(({ id, name, homepage, description, enabled }) => {
        const host = homepage && new URL(homepage).hostname;
        return (
          <li key={id} className={styles.publisher}>
            <Link href={sourcePath(name)} prefetch={false} className={styles.identity}>
              {host ? (
                <img
                  src={`/favicons/${host}.png`}
                  alt="" width={40} height={40} loading="lazy"
                  className={FAVICON_LIGHT_BACKING.has(name) ? "favicon-backing" : undefined}
                />
              ) : <span aria-hidden="true">{name[0]}</span>}
              {name}
            </Link>
            {host && (
              <a className={styles.domain} href={homepage} target="_blank" rel="noopener noreferrer">
                {host.replace(/^www\./, "")}
              </a>
            )}
            <button type="button" className={styles.toggle} role="switch" aria-label={name}
              aria-checked={enabled} onClick={() => toggle(id, !enabled)}>
              <img src={enabled ? "/toggle-on.svg" : "/toggle-off.svg"} alt="" width={24} height={24}
                className="theme-invert-toggle" />
            </button>
            {description && <p>{description}</p>}
          </li>
        );
      })}
    </ul>
  );
}
