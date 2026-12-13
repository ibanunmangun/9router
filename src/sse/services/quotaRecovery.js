import { clearConnectionQuotaLocksIfObserved } from "@/lib/localDb";
import { MODEL_LOCK_PREFIX as LOCK_PREFIX, MODEL_LOCK_ALL as GLOBAL_LOCK } from "open-sse/services/accountFallback.js";

export function buildQuotaProxyOptions(config) {
  if (config.noFitPool || config.source === "error") throw new Error("Quota proxy routing is unavailable");
  return {
    proxyPoolId: config.proxyPoolId || null,
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: config.strictProxy === true,
  };
}

function isWindowExhausted(window) {
  if (!window || typeof window !== "object") return false;
  if (typeof window.used === "number") return window.used >= 100;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage <= 0;
  return false;
}

export function isClaudeUsageAvailable(usage, model = null) {
  if (usage?.message || usage?.plan !== "Claude Code") return false;
  const quotas = usage.quotas;
  if (!quotas || typeof quotas !== "object") return false;
  const entries = Object.entries(quotas).filter(([, window]) =>
    window && typeof window === "object" && (typeof window.used === "number" || typeof window.remainingPercentage === "number"));
  if (!entries.length) return false;
  if (isWindowExhausted(quotas["session (5h)"]) || isWindowExhausted(quotas["weekly (7d)"])) return false;
  const lowerModel = model ? String(model).toLowerCase() : null;
  for (const [key, window] of entries) {
    const family = key.match(/^weekly (.+) \(7d\)$/)?.[1]?.trim().toLowerCase();
    if (family && (!lowerModel || lowerModel.includes(family)) && isWindowExhausted(window)) return false;
  }
  return true;
}

function quotaLockKeys(connection) {
  return Object.keys(connection).filter((key) =>
    key.startsWith(LOCK_PREFIX) && !/(Reason|Source|ClassifiedAt)$/.test(key)
    && Number.isFinite(Date.parse(connection[key])));
}

export function getRecoverableQuotaLockModels(connection, now = null) {
  return quotaLockKeys(connection).filter((key) => {
    if (now !== null && Date.parse(connection[key]) <= now) return false;
    return Number(connection.errorCode) === 429
      || (connection.errorCode == null && Number.isFinite(Date.parse(connection[`${key}ClassifiedAt`])));
  }).map((key) => key === GLOBAL_LOCK ? null : key.slice(LOCK_PREFIX.length));
}

function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).flatMap((window) => {
    if (!window || window.unlimited) return [];
    if (typeof window.remainingPercentage === "number") return [window.remainingPercentage];
    const total = Number(window.total);
    const used = Number(window.used);
    return total > 0 && Number.isFinite(used) ? [((total - used) / total) * 100] : [];
  });
  return measured.length > 0 && measured.every((remaining) => Number.isFinite(remaining) && remaining > 0);
}

function usageReleasesModel(connection, usage, model) {
  switch (connection.provider) {
    case "codex": return usage.limitReached === false;
    case "claude": return isClaudeUsageAvailable(usage, model);
    default: return hasQuotaCapacity(usage.quotas);
  }
}

export async function releaseObservedQuotaLocks(connection, usage = null) {
  if (usage?.message) return false;
  const models = getRecoverableQuotaLockModels(connection).filter((model) =>
    !usage || usageReleasesModel(connection, usage, model));
  if (!models.length && !(Number(connection.errorCode) === 429
    && !quotaLockKeys(connection).length && (!usage || usageReleasesModel(connection, usage, null)))) return false;
  return clearConnectionQuotaLocksIfObserved(connection.id, connection, models);
}

export async function releaseRateLimitFromUsage(connectionId, usage, observation) {
  if (!usage?.quotas || usage.message) return false;
  if (!observation || typeof observation !== "object" || observation.id !== connectionId) return false;
  return releaseObservedQuotaLocks(observation, usage);
}
