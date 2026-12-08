import assert from "node:assert/strict";
import { dbTest } from "../test/integration/dbTest";
import { agents, channels, messageMentions, serverMembers, servers, threadFollows, users } from "../db/schema";
import {
  installAgentInboxPostgresFallback,
  uninstallAgentInboxPostgresFallback,
} from "./agentInboxReadSource";
import {
  addAgent,
  addHuman,
  findOrCreateDM,
  getOrCreateThread,
  listAgentInbox,
  listAgentInboxRowsForTargets,
  markAgentLegacyRead,
  readAgentInboxChainRowsForDismiss,
  readAgentInboxChainTargetSeqs,
  selectAgentInboxChainRows,
} from "./channelService";
import { createMessage } from "./messageService";

dbTest("Postgres fallback serves agent inbox list, rows, dismiss, target seqs, and resume recovery without RisingWave", async ({ db }) => {
  const [owner] = await db.insert(users).values({
    email: "agent-inbox-fallback@test.com",
    name: "FallbackOwner",
    passwordHash: "x",
    emailVerified: true,
  }).returning();
  const [server] = await db.insert(servers).values({
    name: "fallback-srv",
    slug: "fallback-srv",
    ownerId: owner.id,
  }).returning();
  await db.insert(serverMembers).values({ serverId: server.id, userId: owner.id, role: "owner" });
  const [agent] = await db.insert(agents).values({
    serverId: server.id,
    name: "FallbackAgent",
    status: "active",
  }).returning();

  const [general] = await db.insert(channels).values({ serverId: server.id, name: "general", type: "channel" }).returning();
  const [alerts] = await db.insert(channels).values({ serverId: server.id, name: "alerts", type: "channel" }).returning();
  const [quiet] = await db.insert(channels).values({ serverId: server.id, name: "quiet", type: "channel" }).returning();
  await addHuman(general.id, owner.id);
  await addHuman(alerts.id, owner.id);
  await addHuman(quiet.id, owner.id);
  await addAgent(general.id, agent.id);
  await addAgent(alerts.id, agent.id);
  await addAgent(quiet.id, agent.id);

  // Quiet channel: read through its latest message (tests inAgentInbox=false + targetLatestSeq).
  const quietMsg = await createMessage(quiet.id, "user", owner.id, "already read");
  await markAgentLegacyRead(agent.id, quiet.id, quietMsg.seq);

  // General channel: plain unread + followed thread with mention.
  const generalRoot = await createMessage(general.id, "user", owner.id, "hello general");
  const thread = await getOrCreateThread(generalRoot.id, owner.id, "user");
  await db.insert(threadFollows).values({
    followerType: "agent",
    followerId: agent.id,
    threadChannelId: thread.id,
    parentMessageId: generalRoot.id,
    reason: "mentioned",
  });
  const threadMention = await createMessage(thread.id, "user", owner.id, "@FallbackAgent check thread");
  await db.insert(messageMentions).values({
    messageId: threadMention.id,
    messageSeq: threadMention.seq,
    serverId: server.id,
    channelId: thread.id,
    targetType: "agent",
    targetId: agent.id,
    handleAtSendTime: agent.name,
  });

  // Alerts channel: plain unread.
  const alertMsg = await createMessage(alerts.id, "user", owner.id, "disk alert");

  // DM with owner: unread waiting conversation.
  const dm = await findOrCreateDM(server.id, owner.id, agent.id);
  assert.ok(dm !== null);
  const dmMsg = await createMessage(dm.id, "user", owner.id, "hey ping");

  // Without fallback (and no RisingWave), fail closed as before.
  assert.deepEqual(await selectAgentInboxChainRows(agent.id), { source: "unavailable", reason: "rw_unconfigured" });
  assert.equal(await readAgentInboxChainTargetSeqs(agent.id, [general.id]), null);

  installAgentInboxPostgresFallback();
  try {
    // 1. selectAgentInboxChainRows (resume recovery)
    const selection = await selectAgentInboxChainRows(agent.id);
    assert.equal(selection.source, "chain");
    assert.equal(selection.rows.length, 4);
    assert.ok(selection.rows.some((row) => row.targetId === general.id && row.offeredUnread === 1));
    assert.ok(selection.rows.some((row) => row.targetId === thread.id && row.mentionUnread === 1));
    assert.ok(selection.rows.some((row) => row.targetId === alerts.id && row.offeredUnread === 1));
    assert.ok(selection.rows.some((row) => row.targetId === dm.id && row.kind === "dm"));

    // 2. listAgentInbox (unread + pagination + mentions)
    const firstPage = await listAgentInbox(agent.id, server.id, { view: "unread", limit: 2 });
    assert.equal(firstPage.totals.conversations, 4);
    assert.equal(firstPage.totals.dms, 1);
    assert.equal(firstPage.totals.mentions, 1);
    assert.equal(firstPage.items.length, 2);
    assert.equal(firstPage.hasMore, true);
    assert.ok(firstPage.nextBeforeSeq !== null);

    const mentionsOnly = await listAgentInbox(agent.id, server.id, { view: "mentions", limit: 10 });
    assert.equal(mentionsOnly.items.length, 1);
    assert.equal(mentionsOnly.items[0]!.mentions, 1);

    // 3. listAgentInboxRowsForTargets (withWaiting + otherUnread)
    const targetList = await listAgentInboxRowsForTargets(
      agent.id,
      [{ channelId: alerts.id, newestSeq: alertMsg.seq }],
      { withWaiting: true, maxWaiting: 5, serverId: server.id },
    );
    assert.equal(targetList.items.length, 1);
    assert.equal(targetList.items[0]!.target, "#alerts");
    assert.equal(targetList.behind, 0);
    assert.ok((targetList.waitingItems?.length ?? 0) >= 1);

    // 4. readAgentInboxChainRowsForDismiss (targetIds and beforeSeq)
    const dismissOne = await readAgentInboxChainRowsForDismiss(agent.id, { targetIds: [alerts.id] });
    assert.equal(dismissOne.length, 1);
    assert.equal(dismissOne[0]!.targetId, alerts.id);

    const dismissBefore = await readAgentInboxChainRowsForDismiss(agent.id, { beforeSeq: dmMsg.seq, limit: 10 });
    assert.equal(dismissBefore.length, 3);
    assert.ok(dismissBefore.every((row) => row.activitySeq < dmMsg.seq));

    // 5. readAgentInboxChainTargetSeqs (both unread & already-read targets)
    const seqs = await readAgentInboxChainTargetSeqs(agent.id, [alerts.id, quiet.id]);
    assert.ok(seqs !== null);
    const alertSeq = seqs.find((row) => row.targetId === alerts.id);
    assert.deepEqual(alertSeq, {
      targetId: alerts.id,
      latestSeq: alertMsg.seq,
      maxMentionSeq: null,
      lastReadSeq: 0,
      inAgentInbox: true,
      targetLatestSeq: null,
    });
    const quietSeq = seqs.find((row) => row.targetId === quiet.id);
    assert.deepEqual(quietSeq, {
      targetId: quiet.id,
      latestSeq: null,
      maxMentionSeq: null,
      lastReadSeq: 0,
      inAgentInbox: false,
      targetLatestSeq: quietMsg.seq,
    });
  } finally {
    uninstallAgentInboxPostgresFallback();
  }

  // Uninstall restores fail-closed behaviour.
  assert.deepEqual(await selectAgentInboxChainRows(agent.id), { source: "unavailable", reason: "rw_unconfigured" });
});
