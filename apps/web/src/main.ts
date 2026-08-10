import { initRoomsPage } from "./room-page.ts";

/**
 * The page is rooms, whole: create one or join one at the door, draft in it, and take the
 * results to Fabrary. Practicing alone is hosting a room and filling the seats with bots
 * (decided 2026-08-10), so no solo table lives here any more.
 */

const element = (selector: string): HTMLElement => {
  const found = document.querySelector(selector);
  if (found === null) throw new Error(`The draft shell is missing ${selector}.`);
  return found as HTMLElement;
};

const exportList = element("#export-list") as HTMLTextAreaElement;
const exportCopy = element("#export-copy");
const exportStatus = element("#export-status");

/** Copying is a convenience; the list stays selectable so a refusal never strands the drafter. */
exportCopy.onclick = () => {
  exportList.select();
  const copied = navigator.clipboard?.writeText(exportList.value);
  if (copied === undefined) {
    exportStatus.textContent = "Your browser would not copy it. The list is selected, so copy it yourself.";
    return;
  }
  copied.then(
    () => { exportStatus.textContent = "Copied."; },
    () => { exportStatus.textContent = "Your browser would not copy it. The list is selected, so copy it yourself."; }
  );
};

initRoomsPage({ element });
