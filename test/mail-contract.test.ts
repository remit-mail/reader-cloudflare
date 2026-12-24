import assert from "node:assert/strict";
import { it } from "node:test";
import { mailContractOf } from "../npm-scripts/mail-contract.mjs";

const agreed = { migrations: [["one", "CREATE"]], calls: "", events: [], mailJobs: "SyncWorker" };

it("changes when the jobs move to the other Worker, so none runs in two places", () => {
  assert.notEqual(mailContractOf({ ...agreed, mailJobs: "AppWorker" }), mailContractOf(agreed));
});
