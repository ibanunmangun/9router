import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  clearConnectionQuotaLocksIfObserved: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
  getCodexUsage: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  clearConnectionQuotaLocksIfObserved: mocks.clearConnectionQuotaLocksIfObserved,
  getSettings: mocks.getSettings,
  getObservedConnectionModelLock: () => null,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: mocks.getCodexUsage,
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
  getUsageForProvider: vi.fn(),
}));

const MODEL = "gpt-6.2-sol";
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";

function lockedConnection(overrides = {}) {
  return {
    id: "codex-1",
    provider: "codex",
    authType: "oauth",
    accessToken: "token",
    isActive: true,
    testStatus: "unavailable",
    errorCode: 429,
    lastError: "[429]: The usage limit has been reached",
    lastErrorAt: "2026-11-30T12:07:11.717Z",
    providerSpecificData: {},
    [`modelLock_${MODEL}`]: LOCK_UNTIL,
    [`modelLock_${MODEL}ClassifiedAt`]: "2026-11-30T12:07:11.717Z",
    ...overrides,
  };
}

function clearedConnection(connection) {
  return {
    ...connection,
    testStatus: "active",
    errorCode: null,
    lastError: null,
    [`modelLock_${MODEL}`]: null,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.clearConnectionQuotaLocksIfObserved.mockResolvedValue(true);
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.refreshAndUpdateCredentials.mockImplementation(async (connection) => ({ connection, refreshed: false }));
});

describe("Codex usage lock recovery", () => {
  it("clears a stale lock when upstream reports the limit is gone", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockResolvedValue({
      limitReached: false,
      quotas: { session: { used: 10 }, weekly: { used: 10 } },
    });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(true);
    expect(mocks.getCodexUsage).toHaveBeenCalledWith("token", expect.objectContaining({ strictProxy: false }));
    expect(mocks.clearConnectionQuotaLocksIfObserved).toHaveBeenCalledWith("codex-1", locked, [MODEL]);
  });

  it("keeps the lock while upstream still reports the limit", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.clearConnectionQuotaLocksIfObserved).not.toHaveBeenCalled();
  });

  it.each([
    ["the rate limit is missing", { limitReached: false }],
    ["the rate limit is empty", { limitReached: false, quotas: {} }],
    ["a normal quota window is absent", { limitReached: false, quotas: { session: { used: 10 } } }],
  ])("honors Codex's explicit available flag when %s", async (_, usage) => {
    const locked = lockedConnection({ [`modelLock_${MODEL}ClassifiedAt`]: undefined });
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockResolvedValue(usage);

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(true);
    expect(mocks.clearConnectionQuotaLocksIfObserved).toHaveBeenCalledWith(locked.id, locked, [MODEL]);
  });

  it("keeps the lock when the usage endpoint cannot answer", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ message: "Codex connected. Usage API temporarily unavailable (503)." });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.clearConnectionQuotaLocksIfObserved).not.toHaveBeenCalled();
  });

  it("does not probe the same connection more than once per minute", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await recoverCodexRateLimitLocks("codex", MODEL);
    await recoverCodexRateLimitLocks("codex", MODEL);

    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(1);
  });

  it("shares an in-flight probe result with concurrent requests", async () => {
    let signalUsageStarted;
    let resolveUsage;
    let resolveConnections;
    const connections = new Promise((resolve) => { resolveConnections = resolve; });
    const usageStarted = new Promise((resolve) => { signalUsageStarted = resolve; });
    const usage = new Promise((resolve) => { resolveUsage = resolve; });
    mocks.getProviderConnections.mockReturnValue(connections);
    mocks.getCodexUsage.mockImplementation(() => {
      signalUsageStarted();
      return usage;
    });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    const first = recoverCodexRateLimitLocks("codex", MODEL);
    const second = recoverCodexRateLimitLocks("codex", MODEL);
    resolveConnections([lockedConnection()]);
    await usageStarted;
    resolveUsage({ limitReached: false, quotas: { session: { used: 10 }, weekly: { used: 10 } } });

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(1);
  }, 1_000);

  it("fails open when the probe throws", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockRejectedValue(new Error("network down"));

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.clearConnectionQuotaLocksIfObserved).not.toHaveBeenCalled();
  });

  it("ignores providers other than Codex", async () => {
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("claude", MODEL)).resolves.toBe(false);
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });

  it("retries account selection after clearing the stale lock", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections
      .mockResolvedValueOnce([locked])            // first selection: all locked
      .mockResolvedValueOnce([locked])            // recovery reads the lock
      .mockResolvedValue([clearedConnection(locked)]); // second selection: unlocked
    mocks.getCodexUsage.mockResolvedValue({
      limitReached: false,
      quotas: { session: { used: 10 }, weekly: { used: 10 } },
    });

    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    const credentials = await getProviderCredentials("codex", null, MODEL);

    expect(credentials).toMatchObject({ connectionId: "codex-1", availableAccountCount: 1 });
    expect(mocks.clearConnectionQuotaLocksIfObserved).toHaveBeenCalledWith("codex-1", locked, [MODEL]);
  });

  it("recovers classified quota locks without an account error code through the strict proxy", async () => {
    const locked = lockedConnection({ errorCode: null, [`modelLock_${MODEL}ClassifiedAt`]: "2026-12-01T00:00:00.000Z" });
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.resolveConnectionProxyConfig.mockResolvedValue({ strictProxy: true, connectionProxyEnabled: true, connectionProxyUrl: "http://proxy.local" });
    mocks.getCodexUsage.mockResolvedValue({
      limitReached: false,
      quotas: { session: { used: 10 }, weekly: { used: 10 } },
    });
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    expect(await recoverCodexRateLimitLocks("codex", MODEL)).toBe(true);
    expect(mocks.resolveConnectionProxyConfig).toHaveBeenCalledWith({}, locked.id);
    expect(mocks.getCodexUsage).toHaveBeenCalledWith("token", expect.objectContaining({ strictProxy: true, connectionProxyUrl: "http://proxy.local" }));
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not report recovery when a newer lock rejects conditional clearing", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({
      limitReached: false,
      quotas: { session: { used: 10 }, weekly: { used: 10 } },
    });
    mocks.clearConnectionQuotaLocksIfObserved.mockResolvedValue(false);
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    expect(await recoverCodexRateLimitLocks("codex", MODEL)).toBe(false);
  });

  it("does not contact upstream when proxy routing resolution fails", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.resolveConnectionProxyConfig.mockResolvedValue({ source: "error", strictProxy: false });
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    expect(await recoverCodexRateLimitLocks("codex", MODEL)).toBe(false);
    expect(mocks.getCodexUsage).not.toHaveBeenCalled();
    expect(mocks.refreshAndUpdateCredentials).not.toHaveBeenCalled();
  });
});
