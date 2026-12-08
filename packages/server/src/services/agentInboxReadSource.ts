/**
 * Read-source seam and Postgres fallback for the agent inbox chain
 * (`rw_agent_inbox_v7` + `rw_target_latest_v4`).
 *
 * Mirrors `activityReadSource.ts` and `conversationUnreadSource.ts`:
 * - Default override is `null`, so normal deployments and tests keep using
 *   RisingWave (and fail closed with `INBOX_UNAVAILABLE` when unconfigured).
 * - Single-node low-memory self-hosted deployments with
 *   `RAFT_INBOX_POSTGRES_FALLBACK=true` call `installAgentInboxPostgresFallback()`
 *   during startup so `raft inbox check`, `raft inbox dismiss`, `/events?wait_for=`,
 *   and agent resume recovery run directly against Postgres with 0 MB extra RAM.
 */
import type { AgentInboxChainReadOptions, AgentInboxChainRow } from "./channelService";

export type AgentInboxChainTotalsRow = {
  serverId: string;
  conversations: number;
  dms: number;
  mentions: number;
  messages: number;
};

export type AgentInboxReadSource = {
  /** Mirrors `SELECT ... FROM rw_agent_inbox_v7 WHERE agent_id = $1 ...`. */
  queryAgentInboxRows(agentId: string, opts: AgentInboxChainReadOptions): Promise<AgentInboxChainRow[]>;
  /** Mirrors `SELECT server_id, count(*), ... FROM rw_agent_inbox_v7 WHERE agent_id = $1 GROUP BY server_id`. */
  queryAgentInboxTotalsByServer(agentId: string): Promise<AgentInboxChainTotalsRow[]>;
  /** Mirrors `SELECT target_id, latest_seq FROM rw_target_latest_v4 WHERE target_id = ANY($1)`. */
  queryTargetLatestSeqs(targetIds: readonly string[]): Promise<Map<string, number | null>>;
};

let overrideSource: AgentInboxReadSource | null = null;

export function setAgentInboxReadSourceOverride(source: AgentInboxReadSource | null): void {
  overrideSource = source;
}

export function getAgentInboxReadSourceOverride(): AgentInboxReadSource | null {
  return overrideSource;
}

export const postgresAgentInboxReadSource: AgentInboxReadSource = {
  async queryAgentInboxRows(agentId, opts) {
    if (opts.targetIds !== undefined && opts.targetIds.length === 0) {
      return [];
    }
    let limit: number | undefined;
    if (opts.limit !== undefined) {
      limit = Math.trunc(opts.limit);
      if (!Number.isSafeInteger(limit) || limit < 0) {
        throw new Error(`invalid agent inbox page limit: ${opts.limit}`);
      }
      if (limit === 0) return [];
    }

    const { referenceAgentInboxChain } = await import("../test/agentInboxChainReference");
    let rows = await referenceAgentInboxChain(agentId);
    if (opts.kind !== undefined) {
      rows = rows.filter((row) => row.kind === opts.kind);
    }
    if (opts.beforeSeq !== undefined) {
      rows = rows.filter((row) => row.activitySeq < opts.beforeSeq!);
    }
    if (opts.mentionsOnly) {
      rows = rows.filter((row) => row.mentionUnread > 0);
    }
    if (opts.waitingCandidates) {
      rows = rows.filter(
        (row) => row.mentionUnread > 0 || ((row.kind === "thread" || row.kind === "task") && row.parentChannelType === "dm"),
      );
    }
    if (opts.targetIds !== undefined) {
      const wanted = new Set(opts.targetIds);
      rows = rows.filter((row) => wanted.has(row.targetId));
    }
    if (limit !== undefined) {
      rows = [...rows].sort((a, b) => b.activitySeq - a.activitySeq).slice(0, limit);
    }
    return rows;
  },

  async queryAgentInboxTotalsByServer(agentId) {
    const { referenceAgentInboxChain } = await import("../test/agentInboxChainReference");
    const rows = await referenceAgentInboxChain(agentId);
    const byServer = new Map<string, AgentInboxChainTotalsRow>();
    for (const row of rows) {
      let entry = byServer.get(row.serverId);
      if (!entry) {
        entry = { serverId: row.serverId, conversations: 0, dms: 0, mentions: 0, messages: 0 };
        byServer.set(row.serverId, entry);
      }
      entry.conversations += 1;
      if (row.kind === "dm") entry.dms += 1;
      if (row.mentionUnread > 0) entry.mentions += 1;
      entry.messages += row.offeredUnread;
    }
    return [...byServer.values()];
  },

  async queryTargetLatestSeqs(targetIds) {
    const out = new Map<string, number | null>();
    if (targetIds.length === 0) return out;
    const [{ getDb }, { sql }] = await Promise.all([
      import("../db/index"),
      import("drizzle-orm"),
    ]);
    const uniqueIds = [...new Set(targetIds)];
    const idList = sql.join(uniqueIds.map((id) => sql`${id}::text`), sql`, `);
    const result = await getDb().execute(sql`
      WITH proj AS (
        SELECT s.local_channel_id, j.canonical_channel_id
        FROM joint_channel_servers AS s
        JOIN joint_channels AS j ON j.id = s.joint_channel_id
        WHERE s.status = 'active' AND j.status = 'active'
      ), chan_map AS (
        SELECT c.id AS storage_id, c.id AS target_id
        FROM channels AS c
        LEFT JOIN proj AS p ON p.local_channel_id = c.id
        WHERE c.deleted_at IS NULL AND c.archived_at IS NULL AND p.local_channel_id IS NULL
        UNION ALL
        SELECT p.canonical_channel_id AS storage_id, p.local_channel_id AS target_id FROM proj AS p
      )
      SELECT map.target_id::text AS target_id, MAX(m.seq) AS latest_seq
      FROM chan_map AS map
      JOIN messages AS m ON m.channel_id = map.storage_id
      WHERE map.target_id::text IN (${idList})
      GROUP BY map.target_id
    `);
    const rows = (result as unknown as { rows: Array<{ target_id: unknown; latest_seq: unknown }> }).rows;
    for (const row of rows) {
      out.set(String(row.target_id), row.latest_seq == null ? null : Number(row.latest_seq));
    }
    return out;
  },
};

export function installAgentInboxPostgresFallback(): void {
  setAgentInboxReadSourceOverride(postgresAgentInboxReadSource);
}

export function uninstallAgentInboxPostgresFallback(): void {
  setAgentInboxReadSourceOverride(null);
}
