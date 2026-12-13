import { describe, expect, it } from "vitest";

import { getQuotaAvailability } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

describe("getQuotaAvailability", () => {
  it("marks an explicitly empty wallet as depleted", () => {
    expect(getQuotaAvailability([
      { used: 0, total: 0, remainingPercentage: 0, unlimited: false },
    ])).toBe("depleted");
  });

  it("marks a positive wallet as available", () => {
    expect(getQuotaAvailability([
      { used: 0, total: 12.5, remainingPercentage: 100, unlimited: false },
    ])).toBe("available");
  });

  it("keeps rows without a measured balance unknown", () => {
    expect(getQuotaAvailability([{ used: 0, total: 0 }])).toBe("unknown");
  });

  it("keeps unlimited rows unknown", () => {
    expect(getQuotaAvailability([
      { used: 0, total: 0, remainingPercentage: 0, unlimited: true },
    ])).toBe("unknown");
  });

  it("uses a MiniMax remainingPercentage despite its absolute remaining count", () => {
    expect(getQuotaAvailability([
      { used: 800, total: 4000, remaining: 3200, remainingPercentage: 0, unlimited: false },
      { used: 0, total: 0, remainingPercentage: 0, unlimited: true },
      { used: 0, total: 0, unlimited: false },
    ])).toBe("depleted");
  });
});
