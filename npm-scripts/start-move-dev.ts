import { accountOperationsCreateAccount, configOperationsGetConfig } from "@remit/api-http-client";
import { connect, must } from "./dev-api.ts";
import { MOVED_FROM_ACCOUNT } from "./dev-fixtures.ts";
import { startMove } from "./smoke-jobs.ts";

// Runs on the live release, right before a deploy replaces it. smoke:dev waits for the move and
// removes the account, as it does with the one that seed:dev adds.
const target = await connect();
const { accounts } = await must("get-config", configOperationsGetConfig());
const { accountId } =
  accounts.find(({ email }) => email === MOVED_FROM_ACCOUNT.email) ??
  (await must("create-account", accountOperationsCreateAccount({ body: MOVED_FROM_ACCOUNT })));
console.log(JSON.stringify(await startMove(target, accountId)));
