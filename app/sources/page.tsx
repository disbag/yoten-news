import { getViewerId } from "../../src/lib/viewer";
import { getSettingsGroups } from "../../src/lib/sourcePrefs";
import MobileChrome from "../components/MobileChrome";
import Sidebar from "../components/Sidebar";
import SourcesSettings from "../components/SourcesSettings";

export const dynamic = "force-dynamic";
export const metadata = { title: "Источники — Yoten" };

export default async function SourcesPage() {
  const groups = await getSettingsGroups(await getViewerId());

  return (
    <div className="shell directory-screen">
      <div className="mobile-only">
        <MobileChrome activeCategory="none" />
      </div>
      <div className="desktop-only">
        <Sidebar activeCategory="none" />
      </div>
      <main className="sources-directory app-directory">
        <h1>Источники</h1>
        <SourcesSettings groups={groups} />
      </main>
    </div>
  );
}
