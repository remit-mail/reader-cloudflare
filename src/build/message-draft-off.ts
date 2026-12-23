// Off until the next reader version. wrangler.jsonc aliases
// @remit/backend/message-draft-operations, which only the assistant's tool imports, to this file.
export const createMessageDraftFor = async (): Promise<never> => {
  throw new Error(
    "create_message_draft is off on this server for now. Use create_outbox_message: take the recipients and the subject from get_message, and for an answer also the inReplyTo and references in its `reply`.",
  );
};
