import { describe, expect, it } from "vitest";
import { backfillFromDataLake } from "./backfill.js";

describe("backfillFromDataLake", () => {
  it("rejects with the documented not-implemented error", async () => {
    await expect(backfillFromDataLake(1, 2)).rejects.toThrow(/not implemented/);
  });
});
