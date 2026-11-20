import { describe, expect, it, vi } from "vitest";
import { WeightedMemoryBudget } from "./service";

describe("WeightedMemoryBudget", () => {
  it("does not admit work beyond the configured budget", async () => {
    const budget = new WeightedMemoryBudget(64 * 1024 * 1024);
    const firstRelease = await budget.acquire(48 * 1024 * 1024);
    let admitted = false;
    const second = budget.acquire(32 * 1024 * 1024).then((release) => {
      admitted = true;
      return release;
    });

    await vi.waitFor(() => expect(admitted).toBe(false));
    firstRelease();
    const secondRelease = await second;
    expect(admitted).toBe(true);
    expect(budget.peakBytes).toBe(48 * 1024 * 1024);
    secondRelease();
  });

  it("clamps a single oversized job so it cannot deadlock", async () => {
    const budget = new WeightedMemoryBudget(32 * 1024 * 1024);
    const release = await budget.acquire(128 * 1024 * 1024);
    expect(budget.peakBytes).toBe(32 * 1024 * 1024);
    release();
  });

  it("rejects unsafe budgets", () => {
    expect(() => new WeightedMemoryBudget(1)).toThrow("INVALID_MEMORY_BUDGET");
  });
});
