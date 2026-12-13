// Ensure proxyFetch is loaded to patch globalThis.fetch
import "open-sse/index.js";

import { getProviderConnectionById } from "@/lib/localDb";
import { consumeClaudeResetGrant } from "open-sse/services/usage.js";
import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { buildQuotaProxyOptions, releaseObservedQuotaLocks } from "@/sse/services/quotaRecovery.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { refreshAndUpdateCredentials } from "../route.js";

// Spend one free Claude "limit reset" grant (irreversible)
export async function POST(request, { params }) {
  try {
    const { connectionId } = await params;
    const { grantId } = await request.json().catch(() => ({}));

    let connection = await getProviderConnectionById(connectionId);
    if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });
    if (connection.provider !== "claude" || connection.authType !== "oauth") {
      return Response.json({ error: "Limit reset is only available for Claude OAuth connections." }, { status: 400 });
    }

    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData, connection.id);
    const proxyOptions = buildQuotaProxyOptions(proxyConfig);

    ({ connection } = await refreshAndUpdateCredentials(connection, false, proxyOptions));
    const observedConnection = { ...connection };
    const result = await consumeClaudeResetGrant(connection.accessToken, grantId, proxyOptions);

    if (result.ok) {
      try {
        const usage = await getClaudeUsage(connection.accessToken, proxyOptions, { force: true });
        if (usage) await releaseObservedQuotaLocks(observedConnection, usage);
      } catch (error) {
        console.warn(`[Claude Reset] failed to verify local locks: ${error.message}`);
      }
      return Response.json(result);
    }
    const status = result.status >= 400 && result.status < 500 ? result.status : 409;
    return Response.json({ ...result, message: result.message || `Reset not applied: ${result.reason || result.result || "unknown"}` }, { status });
  } catch (error) {
    console.warn(`[Claude Reset] ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}
