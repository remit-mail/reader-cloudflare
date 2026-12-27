import type { Meta, StoryObj } from "@storybook/react-vite";
import type { GoogleClientView } from "../../../../../src/operator-settings-contract";
import {
  type AdminUser,
  adminPage,
  auditPage,
  type Html,
  toResponse,
} from "../../../src/admin-page";
import loginCss from "../styles/login.css?url";

const meta: Meta = {
  title: "Playground/Proposed/Identity/Admin",
  render: (_args, { loaded }) => (
    <iframe title="Admin page" srcDoc={String(loaded.source)} className="h-dvh w-full border-0" />
  ),
};
export default meta;

type Story = StoryObj;

const OPERATOR = "operator@example.com";

const USERS: readonly AdminUser[] = [
  {
    userId: "operator-id",
    email: OPERATOR,
    state: "active",
    passkeys: 1,
    app: true,
    sessions: 2,
    lastSignIn: 1793990000000,
  },
  {
    userId: "person-1",
    email: "person1@example.com",
    state: "active",
    passkeys: 0,
    app: true,
    sessions: 1,
    lastSignIn: 1793900000000,
  },
  {
    userId: "person-2",
    email: "person2@example.com",
    state: "disabled",
    passkeys: 1,
    app: false,
    sessions: 0,
    lastSignIn: null,
  },
  {
    userId: null,
    email: "person3@example.com",
    state: "invited",
    passkeys: 0,
    app: false,
    sessions: 0,
    lastSignIn: null,
  },
];

const GOOGLE_CLIENT: GoogleClientView = {
  state: "Configured",
  clientId: "example.apps.googleusercontent.com",
  services: ["Calendar"],
  updatedAt: 1793990000000,
  updatedBy: OPERATOR,
};

const load = (page: Html) => async () => {
  const parsed = new DOMParser().parseFromString(await toResponse(page).text(), "text/html");
  for (const link of parsed.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")) {
    link.href = loginCss;
  }
  for (const script of parsed.querySelectorAll("script")) script.remove();
  return { source: `<!doctype html>${parsed.documentElement.outerHTML}` };
};

export const People: Story = {
  loaders: [
    load(
      adminPage(
        OPERATOR,
        USERS,
        { ok: true, view: GOOGLE_CLIENT },
        [OPERATOR, "person1@example.com"],
        (email) => email === OPERATOR,
      ),
    ),
  ],
};

export const Audit: Story = {
  loaders: [
    load(
      auditPage(7, [
        {
          at: 1793990000000,
          actor: OPERATOR,
          email: "person1@example.com",
          address: "192.0.2.1",
          event: "Invite",
          outcome: "Succeeded",
          clientId: "",
        },
      ]),
    ),
  ],
};
