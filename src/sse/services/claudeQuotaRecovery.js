/**
 * Recover Claude OAuth model locks invalidated by a usage reset outside 9router.
 *
 * A Claude 429 carries the upstream window reset time (often hours or days away),
 * and the local model lock keeps that deadline. A limit reset grant consumed in
 * claude.ai or Claude Code frees the upstream window immediately, but the lock
 * would keep rejecting requests until the old deadline. Before reporting every
 * account as limited, ask the OAuth usage endpoint whether the window is still
 * exhausted and clear the stale lock when it is not.
 */

import { getProviderConnections } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { buildQuotaProxyOptions, getRecoverableQuotaLockModels, releaseObservedQuotaLocks, isClaudeUsageAvailable } from "./quotaRecovery.js";
export { isClaudeUsageAvailable } from "./quotaRecovery.js";
import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import * as log from "../utils/logger.js";

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 5 min instead of adding one GET per request.
// Matches the usage cache TTL so a probe never reads fresher data than the UI.
const PROBE_TTL_MS = 300_000;
const probeTimes = new Map();
const pendingProbes = new Map();

function probeKey(connectionId, model) {
  return `${connectionId}:${model || "*"}`;
}

async function probeConnection(conn, model) {
  let connection = conn;
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {}, connection.id);
    const proxyOptions = buildQuotaProxyOptions(proxyConfig);

    try {
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `claude | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    const usage = await getClaudeUsage(connection.accessToken, proxyOptions, { force: true });
    if (!isClaudeUsageAvailable(usage, model)) return false;

    if (!await releaseObservedQuotaLocks(conn, usage)) return false;
    log.info("AUTH", `claude | upstream usage reset detected, cleared locks for ${connection.id?.slice(0, 8)}`);
    return true;
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

/**
 * Probe locked Claude OAuth connections and clear locks the upstream has released.
 * @param {string} providerId - resolved provider id
 * @param {string|null} model - requested model
 * @returns {Promise<boolean>} true when at least one connection was unlocked
 */
export async function recoverClaudeRateLimitLocks(providerId, model) {
  if (providerId !== "claude") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((conn) =>
      conn.authType === "oauth"
      && getRecoverableQuotaLockModels(conn, now).some((lockedModel) => lockedModel === null || lockedModel === model)
    );
    if (locked.length === 0) return false;

    let recovered = false;
    for (const conn of locked) {
      const key = probeKey(conn.id, model);
      const pendingProbe = pendingProbes.get(key);
      if (pendingProbe) {
        if (await pendingProbe) recovered = true;
        continue;
      }
      if (now - (probeTimes.get(key) || 0) < PROBE_TTL_MS) continue;

      probeTimes.set(key, now);
      const probe = probeConnection(conn, model);
      pendingProbes.set(key, probe);
      try {
        if (await probe) recovered = true;
      } finally {
        if (pendingProbes.get(key) === probe) pendingProbes.delete(key);
      }
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `claude | usage recovery failed: ${error.message}`);
    return false;
  }
}
