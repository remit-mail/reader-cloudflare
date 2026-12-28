import { mailContract } from "../commit";
import type { MailEnv } from "../env";
import { tenantMail } from "../stubs";
import { mailCaller, newMailJob, runOverMail } from "./mail-call";
import { openRepositories } from "./repositories";

const GOES_ON: readonly string[] = ["Pending", "Running", "Stopping"];

/** Ends a bulk change when the queue gave up on one of its jobs. What was done stays done. */
export const endBulkChange = async (
  env: MailEnv,
  tenantId: string,
  organizeJobId: string,
): Promise<void> => {
  const stub = () => tenantMail(env, tenantId);
  const { call, restored } = mailCaller({ stub, tenantId, contract: mailContract });
  const { organizeJobRequest } = openRepositories(env, call, restored).repositories;
  await runOverMail(newMailJob(), call, async () => {
    const { state } = await organizeJobRequest.get(organizeJobId);
    if (!GOES_ON.includes(state)) return;
    await organizeJobRequest.update(organizeJobId, {
      state: "Failed",
      nextPosition: "",
      errorMessage: "Remit stopped while this was running. What was done stays done.",
    });
  });
};
