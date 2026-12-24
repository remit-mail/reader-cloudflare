import { expect, it } from "vitest";
import { apiConfig } from "../../src/api/config";

// Reader asks this list what holds for an account at Google. Nothing fails when Google is missing.
it("lists Google, where nobody can sign in", async () => {
  const google = (await apiConfig.providers()).find(({ provider }) => provider.key === "google");
  expect(google?.provider.name).toBe("Google");
  expect(google?.client).toBeUndefined();
});
