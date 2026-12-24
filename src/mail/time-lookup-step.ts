import { z } from "zod";

export const timeLookupStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("Start") }),
  z.object({ kind: z.literal("Write"), bookmark: z.boolean() }),
  z.object({ kind: z.literal("Lookup"), times: z.array(z.number()).max(10) }),
  z.object({ kind: z.literal("Rows") }),
  z.object({ kind: z.literal("Restore"), bookmark: z.string().max(100) }),
  z.object({ kind: z.literal("Finish") }),
]);

export type TimeLookupStep = z.infer<typeof timeLookupStep>;

export type TimeLookupAnswer = Record<string, string | number | null | string[]>;
