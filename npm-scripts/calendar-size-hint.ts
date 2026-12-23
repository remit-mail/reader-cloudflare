import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HINTS = {
  en: "A very large calendar can't be added for now.",
  nl: "Een heel grote agenda kan voorlopig niet worden toegevoegd.",
  de: "Ein sehr großer Kalender kann vorerst nicht hinzugefügt werden.",
  fr: "Un agenda très volumineux ne peut pas être ajouté pour le moment.",
};

// The form for a new calendar has its own words for a feed that was refused and leaves out the
// reason. Goes with src/mail/calendar-feed-limit.ts, when reader stores a feed in parts.
export const addCalendarSizeHint = (outDir: string): void => {
  for (const [language, hint] of Object.entries(HINTS)) {
    const file = join(outDir, "locales", language, "common.json");
    const words = JSON.parse(readFileSync(file, "utf8"));
    words.subscribeCalendar.failedRead += ` ${hint}`;
    writeFileSync(file, JSON.stringify(words));
  }
};
