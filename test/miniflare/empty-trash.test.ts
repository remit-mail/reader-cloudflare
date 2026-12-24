import { eml, FakeImapServer } from "@remit/mailbox-service/test-helpers/fake-imap";
import { expect, it } from "vitest";
import { personWith } from "../fixtures/person";
import { accountIn, folderIn, syncFolder } from "../fixtures/tenant-mail";

interface Trash {
  readonly messageCount: number;
  readonly confirmation: string;
}

it("refuses to empty Trash when it holds other mail than the person was asked about", async () => {
  const { accountConfigId, api, inObject, jobs } = await personWith("empty-trash");
  // The first request makes the person's own row, which the folders hang off.
  expect((await api("GET", "/config")).status).toBe(200);
  const server = new FakeImapServer();
  server.addFolder("Trash");
  const { accountId, trashId } = await inObject(async ({ mail }) => {
    const accountId = await accountIn(mail, accountConfigId);
    const trashId = await folderIn(mail, accountId, "Trash");
    await mail.mailboxSpecialUse.create(trashId, "Trash");
    return { accountId, trashId };
  });
  const receive = (subject: string) => {
    server.deliver("Trash", eml({ Subject: subject, "Message-ID": `<${subject}@remit.test>` }));
    return inObject((stores) => syncFolder(stores, server, trashId, accountId, accountConfigId));
  };
  const ask = async (): Promise<Trash> => {
    const response = await api("GET", `/accounts/${accountId}/trash`);
    expect(response.status).toBe(200);
    return response.json();
  };
  const press = async (confirmation: string) => {
    const query = new URLSearchParams({ confirmation });
    const response = await api("POST", `/accounts/${accountId}/trash/empty?${query}`);
    return { status: response.status, body: await response.json() };
  };
  const erases = () => jobs.flatMap(({ event }) => (event.type === "EMPTY_TRASH" ? [event] : []));

  await receive("first");
  await receive("second");
  const asked = await ask();
  expect(asked).toMatchObject({ messageCount: 2, arrivingCount: 0 });

  await receive("later");
  expect(await press(asked.confirmation)).toMatchObject({
    status: 409,
    body: { code: "trash_changed" },
  });
  expect(erases()).toEqual([]);

  const askedAgain = await ask();
  expect(askedAgain.messageCount).toBe(3);
  expect(await press(askedAgain.confirmation)).toEqual({ status: 200, body: { deletedCount: 3 } });
  // Version 4 erases what this press marked, and no mail that comes after it.
  expect(erases()).toMatchObject([{ accountId, schemaVersion: 4 }]);
});
