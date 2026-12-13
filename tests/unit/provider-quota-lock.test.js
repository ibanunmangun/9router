import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  extendConnectionModelLock: vi.fn(),
  clearConnectionModelLockIfObserved: vi.fn(),
  getObservedConnectionModelLock: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  validateApiKey: vi.fn(),
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  getApiKeyMetadata: vi.fn(),
  touchApiKey: vi.fn(),
  extendConnectionModelLock: mocks.extendConnectionModelLock,
  clearConnectionModelLockIfObserved: mocks.clearConnectionModelLockIfObserved,
  getObservedConnectionModelLock: mocks.getObservedConnectionModelLock,
}));

// Avoid picking up network/proxy configs by mocking it out entirely
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn().mockResolvedValue({}),
  pickProxyPoolId: vi.fn().mockReturnValue(null)
}));

import { markAccountUnavailable, clearAccountError } from "../../src/sse/services/auth.js";
import { MODEL_LOCK_ALL, checkFallbackError, isQuotaExhaustion, getEarliestModelLockUntil } from "../../open-sse/services/accountFallback.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";

describe("Existing fallback characterization", () => {
  it("keeps quota detection and fallback cooldown behavior unchanged", () => {
    expect(isQuotaExhaustion(403, "Quota exceeded")).toBe(true);
    expect(isQuotaExhaustion(429, "Rate limited")).toBe(false);
    expect(checkFallbackError(429, "Rate limited", 0)).toEqual({ shouldFallback: true, cooldownMs: 2000, newBackoffLevel: 1 });
  });
});

describe("upstream provider lock policy", () => {
  const connectionId = "conn_123";
  const provider = "test_provider";
  const model = "test/model-1";

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProviderConnections.mockResolvedValue([
      { id: connectionId, backoffLevel: 0, testStatus: "active" }
    ]);
  });

  it("applies per-model lock for transient 429 without resetsAtMs", async () => {
    const status = 429;
    const errorText = "Rate limited";

    const result = await markAccountUnavailable(connectionId, status, errorText, provider, model, null);

    expect(result.shouldFallback).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      connectionId,
      expect.objectContaining({
        [`modelLock_${model}`]: expect.any(String), // The specific model is locked
        testStatus: "unavailable"
      })
    );
    // Ensure MODEL_LOCK_ALL is NOT set
    const updateCall = mocks.updateProviderConnection.mock.calls[0][1];
    expect(updateCall[MODEL_LOCK_ALL]).toBeUndefined();
  });

  it("applies per-model lock for quota exhaustion without explicit resetsAtMs", async () => {
    const status = 403;
    const errorText = "Quota exceeded";

    const result = await markAccountUnavailable(connectionId, status, errorText, provider, model, null);

    expect(result.shouldFallback).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      connectionId,
      expect.objectContaining({ [`modelLock_${model}`]: expect.any(String), errorCode: status, testStatus: "unavailable" }),
    );
    expect(mocks.extendConnectionModelLock).not.toHaveBeenCalled();
  });

  it("keeps account-quota wording model-scoped and caps generic provider resets", async () => {
    const status = 403;
    const errorText = "Account usage limit reached";
    // 5 hours in the future
    const resetsAtMs = Date.now() + 5 * 3600 * 1000;

    const result = await markAccountUnavailable(connectionId, status, errorText, provider, model, resetsAtMs);

    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBe(MAX_RATE_LIMIT_COOLDOWN_MS);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      connectionId,
      expect.objectContaining({ [`modelLock_${model}`]: expect.any(String), backoffLevel: 0 }),
    );
    expect(mocks.updateProviderConnection.mock.calls[0][1]).not.toHaveProperty(MODEL_LOCK_ALL);
  });

  it.each(["claude", "antigravity"])("retains exact long reset windows for %s", async (preciseProvider) => {
    const status = 403;
    const errorText = "Usage limit reached";
    // 5 hours in the future (exceeds 30 min MAX_RATE_LIMIT_COOLDOWN_MS)
    const resetsAtMs = Date.now() + 5 * 3600 * 1000;

    const result = await markAccountUnavailable(connectionId, status, errorText, preciseProvider, model, resetsAtMs);

    expect(result.cooldownMs).toBeGreaterThan(MAX_RATE_LIMIT_COOLDOWN_MS);
    expect(result.cooldownMs).toBeCloseTo(5 * 3600 * 1000, -2);
  });

  it("overwrites the affected legacy lock without touching unrelated metadata", async () => {
    mocks.getProviderConnections.mockResolvedValue([{
      id: connectionId, backoffLevel: 0,
      [`modelLock_${model}`]: new Date(Date.now() + 86_400_000).toISOString(),
      [`modelLock_${model}Reason`]: "Account quota exceeded",
      modelLock_other: new Date(Date.now() + 86_400_000).toISOString(),
    }]);

    const result = await markAccountUnavailable(connectionId, 429, "Rate limited", provider, model);
    expect(result.cooldownMs).toBe(2000);
    const patch = mocks.updateProviderConnection.mock.calls[0][1];
    expect(patch).toMatchObject({
      [`modelLock_${model}Reason`]: null,
      [`modelLock_${model}Source`]: null,
      [`modelLock_${model}ClassifiedAt`]: null,
      errorCode: 429, backoffLevel: 1,
    });
    expect(Date.parse(patch[`modelLock_${model}`]) - Date.now()).toBeLessThanOrEqual(2000);
    expect(patch).not.toHaveProperty("modelLock_other");
    expect(mocks.extendConnectionModelLock).not.toHaveBeenCalled();
  });

  it("uses normal fallback rules when a supplied reset has expired", async () => {
    const result = await markAccountUnavailable(connectionId, 429, "Rate limited", provider, model, Date.now() - 1);
    expect(result).toEqual({ shouldFallback: true, cooldownMs: 2000 });
  });
});

describe("legacy lock cleanup after success", () => {
  beforeEach(() => vi.clearAllMocks());

  it("clears model/global/expired locks and metadata while retaining an active sibling", async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    await clearAccountError("conn_123", {
      testStatus: "unavailable", lastError: "limited",
      modelLock_model: future, modelLock_modelClassifiedAt: past,
      [MODEL_LOCK_ALL]: future, [`${MODEL_LOCK_ALL}Reason`]: "quota",
      modelLock_expired: past, modelLock_expiredSource: "target_response",
      modelLock_sibling: future, modelLock_siblingClassifiedAt: past,
    }, "model");

    const patch = mocks.updateProviderConnection.mock.calls[0][1];
    expect(patch).toMatchObject({
      modelLock_model: null, modelLock_modelClassifiedAt: null,
      [MODEL_LOCK_ALL]: null, [`${MODEL_LOCK_ALL}Reason`]: null,
      modelLock_expired: null, modelLock_expiredSource: null,
    });
    expect(patch).not.toHaveProperty("modelLock_sibling");
    expect(patch).not.toHaveProperty("modelLock_siblingClassifiedAt");
    expect(patch).not.toHaveProperty("testStatus");
  });

  it("resets health when only a succeeded lock and its future-dated metadata remain", async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    await clearAccountError("conn_123", {
      testStatus: "unavailable", modelLock_model: future, modelLock_modelClassifiedAt: future,
    }, "model");
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("conn_123", expect.objectContaining({
      modelLock_model: null, modelLock_modelClassifiedAt: null,
      testStatus: "active", errorCode: null, backoffLevel: 0,
    }));
  });

  it("excludes metadata from the earliest retry deadline", () => {
    const actual = new Date(Date.now() + 60_000).toISOString();
    expect(getEarliestModelLockUntil({ modelLock_model: actual, modelLock_modelClassifiedAt: new Date(Date.now() + 1000).toISOString() })).toBe(actual);
  });
});
