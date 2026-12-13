// A usage read that shows quota available again must unlock a 429-limited account,
// and Claude/Codex locks are probed in the background while another account serves.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  clearConnectionQuotaLocksIfObserved: vi.fn(),
  getSettings: vi.fn(),
  recoverClaudeRateLimitLocks: vi.fn(),
  recoverCodexRateLimitLocks: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
  clearConnectionQuotaLocksIfObserved: mocks.clearConnectionQuotaLocksIfObserved,
  getSettings: mocks.getSettings,
  getObservedConnectionModelLock: () => null,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({}),
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({ FREE_PROVIDERS: {}, resolveProviderId: (p) => p }));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/services/codexQuotaRecovery.js", () => ({
  recoverCodexRateLimitLocks: mocks.recoverCodexRateLimitLocks,
}));
vi.mock("@/sse/services/claudeQuotaRecovery.js", async (importOriginal) => ({
  ...(await importOriginal()),
  recoverClaudeRateLimitLocks: mocks.recoverClaudeRateLimitLocks,
}));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({ refreshAndUpdateCredentials: vi.fn() }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { releaseRateLimitFromUsage, getProviderCredentials } = await import("@/sse/services/auth.js");
const { buildQuotaProxyOptions } = await import("@/sse/services/quotaRecovery.js");

const MIN = 60_000;
const at = (ms) => new Date(Date.now() + ms).toISOString();

const limited = (extra = {}) => ({
  id: "acc-1",
  provider: "glm",
  testStatus: "unavailable",
  errorCode: 429,
  lastError: "rate limited",
  lastErrorAt: at(-10 * MIN),
  backoffLevel: 3,
  "modelLock_glm-5": at(2 * 24 * 60 * MIN),
  "modelLock_glm-5ClassifiedAt": at(-10 * MIN),
  ...extra,
});
const percentQuota = (remainingPercentage) => ({ quotas: { weekly: { remainingPercentage, resetAt: at(MIN), unlimited: false } } });
const claudeUsage = (fable) => ({
  plan: "Claude Code",
  quotas: {
    "session (5h)": { used: 10, remainingPercentage: 90 },
    "weekly (7d)": { used: 20, remainingPercentage: 80 },
    "weekly sonnet (7d)": { used: 30, remainingPercentage: 70 },
    "weekly fable (7d)": { used: fable, remainingPercentage: 100 - fable },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clearConnectionQuotaLocksIfObserved.mockResolvedValue(true);
});

describe("releaseRateLimitFromUsage", () => {
  it("unlocks a 429 account when usage shows quota left", async () => {
    const observed = limited();
    expect(await releaseRateLimitFromUsage("acc-1", percentQuota(40), observed)).toBe(true);
    expect(mocks.clearConnectionQuotaLocksIfObserved).toHaveBeenCalledWith("acc-1", observed, ["glm-5"]);
  });

  it("reads used/total windows too", async () => {
    mocks.getProviderConnectionById.mockResolvedValue(limited());
    const usage = { quotas: { monthly: { used: 50, total: 100 }, extra: { used: 0, total: 0, unlimited: true } } };
    expect(await releaseRateLimitFromUsage("acc-1", usage, limited())).toBe(true);
  });

  it.each([
    ["a window is exhausted", limited(), percentQuota(0)],
    ["usage is a soft failure", limited(), { message: "Usage API unavailable" }],
    ["usage has no measured window", limited(), { quotas: { x: { unlimited: true } } }],
    ["the error is not a 429", limited({ errorCode: 401 }), percentQuota(40)],
    ["the error is a transient server failure", limited({ errorCode: 503 }), percentQuota(40)],
    ["classification metadata is malformed", limited({ errorCode: null, "modelLock_glm-5ClassifiedAt": "invalid" }), percentQuota(40)],
  ])("keeps the lock when %s", async (_, conn, usage) => {
    mocks.getProviderConnectionById.mockResolvedValue(conn);
    expect(await releaseRateLimitFromUsage("acc-1", usage, conn)).toBe(false);
    expect(mocks.clearConnectionQuotaLocksIfObserved).not.toHaveBeenCalled();
  });

  it("clears a stale 429 status whose lock already expired", async () => {
    const observed = limited({ "modelLock_glm-5": at(-MIN) });
    expect(await releaseRateLimitFromUsage("acc-1", percentQuota(40), observed)).toBe(true);
    expect(mocks.clearConnectionQuotaLocksIfObserved).toHaveBeenCalledWith("acc-1", observed, ["glm-5"]);
  });

  it("uses complete normal-window evidence for Codex", async () => {
    const codex = limited({
      provider: "codex",
      "modelLock_gpt-5.5": at(MIN),
      "modelLock_gpt-5.5ClassifiedAt": at(-MIN),
      "modelLock_glm-5": undefined,
    });
    mocks.getProviderConnectionById.mockResolvedValue(codex);
    const usage = {
      limitReached: false,
      quotas: { session: { used: 10, total: 100 }, weekly: { used: 20, total: 100 }, review_weekly: { used: 100, total: 100 } },
    };
    expect(await releaseRateLimitFromUsage("acc-1", usage, codex)).toBe(true);
    mocks.updateProviderConnection.mockClear();
    expect(await releaseRateLimitFromUsage("acc-1", { ...usage, limitReached: true }, codex)).toBe(false);
  });

  it("uses Codex's explicit availability flag without requiring both normal windows", async () => {
    const codex = limited({ provider: "codex", "modelLock_glm-5ClassifiedAt": undefined });
    expect(await releaseRateLimitFromUsage("acc-1", { limitReached: false, quotas: { session: { used: 10 } } }, codex)).toBe(true);
    expect(mocks.clearConnectionQuotaLocksIfObserved).toHaveBeenCalledWith("acc-1", codex, ["glm-5"]);
  });

  it.each([
    ["the Codex limit flag is absent", { quotas: { session: { used: 10, total: 100 }, weekly: { used: 20, total: 100 } } }],
  ])("keeps a Codex lock when %s", async (_, usage) => {
    const codex = limited({
      provider: "codex",
      "modelLock_gpt-5.5": at(MIN),
      "modelLock_gpt-5.5ClassifiedAt": at(-MIN),
      "modelLock_glm-5": undefined,
    });
    expect(await releaseRateLimitFromUsage("acc-1", usage, codex)).toBe(false);
    expect(mocks.clearConnectionQuotaLocksIfObserved).not.toHaveBeenCalled();
  });

  it("releases upstream locks without classification metadata from a connection-level 429", async () => {
    const legacy = limited({ "modelLock_glm-5ClassifiedAt": undefined });
    expect(await releaseRateLimitFromUsage("acc-1", percentQuota(40), legacy)).toBe(true);
    expect(mocks.clearConnectionQuotaLocksIfObserved).toHaveBeenCalledWith("acc-1", legacy, ["glm-5"]);
  });

  it("releases only the Claude model locks whose windows have capacity", async () => {
    const claude = limited({
      provider: "claude",
      "modelLock_glm-5": undefined,
      "modelLock_claude-sonnet-5-5": at(MIN),
      "modelLock_claude-sonnet-5-5ClassifiedAt": at(-MIN),
      "modelLock_claude-fable-5-2": at(MIN),
      "modelLock_claude-fable-5-2ClassifiedAt": at(-MIN),
    });
    mocks.getProviderConnectionById.mockResolvedValue(claude);
    expect(await releaseRateLimitFromUsage("acc-1", claudeUsage(100), claude)).toBe(true);
    // Fable weekly still exhausted: its lock and the error status stay
    expect(mocks.clearConnectionQuotaLocksIfObserved).toHaveBeenCalledWith("acc-1", claude, ["claude-sonnet-5-5"]);
  });

  it("keeps a Claude account-wide lock if a model window is exhausted", async () => {
    const claude = limited({
      provider: "claude",
      "modelLock_glm-5": undefined,
      "modelLock___all": at(MIN),
      "modelLock___allClassifiedAt": at(-MIN),
    });
    expect(await releaseRateLimitFromUsage("acc-1", claudeUsage(100), claude)).toBe(false);
    expect(mocks.clearConnectionQuotaLocksIfObserved).not.toHaveBeenCalled();
  });

  it("refuses a timestamp without the pre-read lock snapshot", async () => {
    expect(await releaseRateLimitFromUsage("acc-1", percentQuota(40), Date.now())).toBe(false);
    expect(mocks.clearConnectionQuotaLocksIfObserved).not.toHaveBeenCalled();
  });

  it("releases classified model and account quotas without requiring a 429 status", async () => {
    const observed = limited({
      errorCode: null,
      "modelLock_glm-5ClassifiedAt": at(-MIN),
      "modelLock_glm-5Reason": "usage limit reached",
      "modelLock___all": at(MIN),
      "modelLock___allClassifiedAt": at(-MIN),
    });

    expect(await releaseRateLimitFromUsage("acc-1", percentQuota(40), observed)).toBe(true);
    expect(mocks.clearConnectionQuotaLocksIfObserved).toHaveBeenCalledWith("acc-1", observed, ["glm-5", null]);
  });
});

describe("quota proxy routing", () => {
  it("preserves strict pool identity when its URL cannot be resolved", () => {
    expect(buildQuotaProxyOptions({ strictProxy: true, proxyPoolId: "inactive-pool", connectionProxyEnabled: false })).toMatchObject({
      strictProxy: true, proxyPoolId: "inactive-pool", connectionProxyEnabled: false,
    });
  });

  it.each([{ source: "error" }, { noFitPool: true, strictProxy: true }])("rejects unresolved routing instead of allowing direct access: %j", (config) => {
    expect(() => buildQuotaProxyOptions(config)).toThrow("Quota proxy routing is unavailable");
  });
});

describe("background Claude/Codex lock probe", () => {
  it("probes locked accounts while another account serves the request", async () => {
    mocks.getProviderConnections.mockResolvedValue([{ id: "ok", priority: 1, isActive: true }]);
    mocks.getSettings.mockResolvedValue({});
    mocks.recoverClaudeRateLimitLocks.mockResolvedValue(false);
    expect((await getProviderCredentials("claude", null, "claude-sonnet-5-5")).connectionId).toBe("ok");
    expect(mocks.recoverClaudeRateLimitLocks).toHaveBeenCalledWith("claude", "claude-sonnet-5-5");
  });

  it("does not probe providers without a recovery hook", async () => {
    mocks.getProviderConnections.mockResolvedValue([{ id: "ok", priority: 1, isActive: true }]);
    mocks.getSettings.mockResolvedValue({});
    await getProviderCredentials("glm");
    expect(mocks.recoverClaudeRateLimitLocks).not.toHaveBeenCalled();
    expect(mocks.recoverCodexRateLimitLocks).not.toHaveBeenCalled();
  });
});
