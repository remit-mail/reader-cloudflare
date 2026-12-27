import { randomBytes } from "node:crypto";
import { cfApi } from "./cf-api.mjs";

const secretsPath = ({ accountId, storeId }) =>
  `/accounts/${accountId}/secrets_store/stores/${storeId}/secrets`;

export const hasStoreSecret = async (store, name) => {
  const listed = await cfApi(
    store.token,
    "GET",
    `${secretsPath(store)}?search=${encodeURIComponent(name)}&per_page=100`,
  );
  return listed.some((secret) => secret.name === name);
};

export const ensureStoreSecret = async (store, { name, comment }) => {
  if (await hasStoreSecret(store, name)) {
    console.log(`store-secret: ${name} exists; its value stays where it is`);
    return;
  }
  await cfApi(store.token, "POST", secretsPath(store), [
    {
      name,
      value: randomBytes(32).toString("base64"),
      scopes: ["workers"],
      comment,
    },
  ]);
  console.log(`store-secret: created ${name}`);
};
