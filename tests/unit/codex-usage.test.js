import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  proxyAwareFetch: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: mocks.proxyAwareFetch,
}));

describe("Codex usage", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("preserves explicit not-limited usage evidence", async () => {
    mocks.proxyAwareFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        plan_type: "plus",
        rate_limit: {
          limit_reached: false,
          primary_window: { used_percent: 10 },
          secondary_window: { percent_used: 20 },
        },
      }),
    });

    const { getCodexUsage } = await import("../../open-sse/services/usage/codex.js");

    await expect(getCodexUsage("token")).resolves.toEqual({
      plan: "plus",
      limitReached: false,
      resetCredits: { availableCount: 0 },
      quotas: {
        session: { used: 10, total: 100, remaining: 90, resetAt: null, unlimited: false },
        weekly: { used: 20, total: 100, remaining: 80, resetAt: null, unlimited: false },
      },
    });
  });

  it("does not turn missing or malformed rate-limit fields into availability evidence", async () => {
    mocks.proxyAwareFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        plan_type: "plus",
        rate_limit: {
          limit_reached: "false",
          primary_window: { used_percent: "0" },
          secondary_window: { percent_used: null },
        },
      }),
    });

    const { getCodexUsage } = await import("../../open-sse/services/usage/codex.js");

    await expect(getCodexUsage("token")).resolves.toEqual({
      plan: "plus",
      resetCredits: { availableCount: 0 },
      quotas: {},
    });
  });
});
