import {
  type PublicKeyCredentialRequestOptionsJSON,
  startAuthentication,
} from "@simplewebauthn/browser";
import { followColorScheme } from "./scheme";

const FLASH_KEY = "login-admin-flash";

interface Flash {
  readonly tone: "ok" | "danger";
  readonly message: string;
}

const banner = (): HTMLElement | null => document.getElementById("banner");

const showFlash = (flash: Flash): void => {
  const element = banner();
  if (!element) return;
  element.hidden = false;
  element.className = `banner ${flash.tone}`;
  element.replaceChildren();
  const text = document.createElement("p");
  text.textContent = flash.message;
  element.append(text);
  if (flash.tone === "danger") {
    const link = document.createElement("a");
    const issues = element.dataset.issues ?? "";
    link.href = `${issues}?${new URLSearchParams({ title: "remit admin action failed", body: flash.message }).toString()}`;
    link.target = "_blank";
    link.rel = "noreferrer";
    link.textContent = "Report an issue";
    element.append(link);
  }
  element.scrollIntoView({ block: "center" });
};

const remember = (flash: Flash): void => {
  try {
    sessionStorage.setItem(FLASH_KEY, JSON.stringify(flash));
  } catch {
    showFlash(flash);
  }
};

const recall = (): void => {
  try {
    const stored = sessionStorage.getItem(FLASH_KEY);
    sessionStorage.removeItem(FLASH_KEY);
    if (stored) showFlash(JSON.parse(stored) as Flash);
  } catch {
    return;
  }
};

const postJson = async (
  path: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const parsed: unknown = await response.json().catch(() => ({}));
  return {
    status: response.status,
    body: typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {},
  };
};

const messageOf = (body: Record<string, unknown>, status: number): string =>
  typeof body.message === "string" ? body.message : `The login site answered ${status}.`;

const proofFor = async (
  opened: Record<string, unknown>,
): Promise<Record<string, unknown> | null> => {
  if (opened.method === "None") return {};
  if (opened.method === "Passkey") {
    const assertion = await startAuthentication({
      optionsJSON: opened.options as PublicKeyCredentialRequestOptionsJSON,
    });
    return { assertion };
  }
  const code = window.prompt("Enter the code from your authenticator app");
  return code ? { totpCode: code.trim() } : null;
};

const googleClientOf = (form: HTMLFormElement): Record<string, unknown> => {
  const data = new FormData(form);
  return {
    clientId: String(data.get("clientId")).trim(),
    clientSecret: String(data.get("clientSecret")).trim(),
    services: String(data.get("services")).split(","),
  };
};

interface Point {
  readonly label: string;
  readonly bookmark: string;
}

const fillRestore = (targetEmail: string, bookmark: string): void => {
  const person = document.querySelector<HTMLSelectElement>("#restore-email");
  const field = document.querySelector<HTMLInputElement>("#restore-bookmark");
  if (person === null || field === null) throw new Error("the form that puts mail back is missing");
  person.value = targetEmail;
  field.value = bookmark;
  field.scrollIntoView({ block: "center" });
};

const showPoints = (message: string, points: readonly Point[], targetEmail: string): void => {
  const element = document.getElementById("mail-points");
  if (element === null) throw new Error("the list of points is missing");
  const text = document.createElement("p");
  text.textContent = message;
  element.replaceChildren(
    text,
    ...points.map(({ label, bookmark }) => {
      const choose = document.createElement("button");
      choose.type = "button";
      choose.className = "button";
      choose.textContent = label;
      choose.addEventListener("click", () => fillRestore(targetEmail, bookmark));
      return choose;
    }),
  );
  element.hidden = false;
};

const settingsOf = (form: HTMLFormElement): Record<string, unknown> => {
  if (form.dataset.action === "SetGoogleClient") return { googleClient: googleClientOf(form) };
  if (form.dataset.action === "FindMailPoints") return { time: new FormData(form).get("time") };
  if (form.dataset.action === "RestoreMail") {
    return { bookmark: new FormData(form).get("bookmark") };
  }
  return {};
};

const runAction = async (form: HTMLFormElement): Promise<void> => {
  const action = form.dataset.action ?? "";
  const input = form.querySelector<HTMLInputElement | HTMLSelectElement>("[name=targetEmail]");
  const targetEmail = input ? input.value : (form.dataset.target ?? "");
  const opened = await postJson("/app/admin/challenge", { action, targetEmail });
  if (opened.status !== 200) {
    showFlash({ tone: "danger", message: messageOf(opened.body, opened.status) });
    return;
  }
  const proof = await proofFor(opened.body).catch((error: unknown) => {
    showFlash({
      tone: "danger",
      message: `The confirmation prompt did not finish: ${error instanceof Error ? error.message : String(error)}.`,
    });
    return null;
  });
  if (proof === null) return;
  const done = await postJson("/app/admin/action", {
    adminChallengeId: opened.body.adminChallengeId,
    action,
    targetEmail,
    ...proof,
    ...settingsOf(form),
  });
  if (done.status !== 200) {
    // No reload: what was filled in stays, because Google shows a client secret only once.
    showFlash({ tone: "danger", message: messageOf(done.body, done.status) });
    return;
  }
  const answer = done.body.message;
  if (Array.isArray(done.body.points)) {
    // No reload: the operator chooses one of these for the next form.
    showPoints(String(answer), done.body.points as Point[], targetEmail);
    return;
  }
  if (typeof answer === "string") remember({ tone: "ok", message: answer });
  // The browser scrolls back down to the form. An answer shows once, at the top, so stay there.
  history.scrollRestoration = typeof answer === "string" ? "manual" : "auto";
  window.location.reload();
};

const bindForm = (form: HTMLFormElement): void => {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    runAction(form).catch((error: unknown) => {
      showFlash({
        tone: "danger",
        message: `The action did not finish: ${error instanceof Error ? error.message : String(error)}.`,
      });
    });
  });
};

followColorScheme();

document.addEventListener("DOMContentLoaded", () => {
  recall();
  for (const form of document.querySelectorAll<HTMLFormElement>("form.admin-action")) {
    bindForm(form);
  }
});
