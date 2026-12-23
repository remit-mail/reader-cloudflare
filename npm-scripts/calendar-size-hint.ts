import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HINTS = {
  en: "A large calendar, with more than 1,000 events, can't be added for now.",
  nl: "Een grote agenda, met meer dan 1.000 afspraken, kan voorlopig niet worden toegevoegd.",
  de: "Ein großer Kalender mit mehr als 1.000 Terminen kann vorerst nicht hinzugefügt werden.",
  fr: "Un grand agenda, avec plus de 1 000 événements, ne peut pas être ajouté pour le moment.",
};

// The form for a new calendar has its own words for a feed that was refused and leaves out the
// reason. Temporary, goes with src/mail/calendar-feed-limit.ts, when reader stores a feed in parts.
export const addCalendarSizeHint = (outDir: string): void => {
  for (const [language, hint] of Object.entries(HINTS)) {
    const file = join(outDir, "locales", language, "common.json");
    const words = JSON.parse(readFileSync(file, "utf8"));
    words.subscribeCalendar.failedRead += ` ${hint}`;
    writeFileSync(file, JSON.stringify(words));
  }
};
