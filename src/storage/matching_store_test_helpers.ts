/** @file 为 KV 与 Turso 判定缓存提供相同的持久化、隔离及淘汰契约检查。 */
import { assert, assertEquals } from "../test_helpers.ts";
import type { MatchingEntry, MatchingStore } from "./matching_types.ts";
import { matchingRuntimeForDay } from "../services/matching_engine.ts";

/**
 * 验证两个独立用户缓存的租约、重试兼容、过期及数量边界。
 * @param {MatchingStore} store 主用户缓存。
 * @param {MatchingStore} other 另一用户缓存。
 */
export async function verifyMatchingStore(
  store: MatchingStore,
  other: MatchingStore,
): Promise<void> {
  const now = Date.now();
  assert(await store.acquire("one", now));
  assertEquals(await store.acquire("two", now), false);
  assert(await other.acquire("two", now));
  await store.release("two");
  assertEquals(await store.acquire("two", now), false);
  assert(await store.acquire("two", now + 120001));
  assertEquals(await store.renew("one", now + 120001), false);
  assertEquals(await store.renew("two", now + 240002), false);
  await store.release("one");
  assertEquals(await store.acquire("three", now + 120002), false);
  await store.release("two");
  const base: MatchingEntry = {
    key: "keep",
    topicId: "topic",
    postId: "post",
    fingerprint: "hash",
    config: "config",
    lastSeenAt: now,
    expiresAt: now + 86400000,
    result: null,
    attempts: 0,
    retryAt: 0,
  };
  await store.put(base);
  assertEquals(await other.get("keep"), undefined);
  assertEquals(await store.getMany(["keep", "absent"]), [base]);
  assertEquals(await other.getMany(["keep"]), []);
  assertEquals(await store.getMany([]), []);
  await store.put({ ...base, key: "expired", expiresAt: now - 1 });
  const queued = {
    id: "post",
    title: "待处理",
    body: "",
    excerpt: "",
    comments: [],
    commentReplies: [],
    url: "https://example.com",
    publishedAt: "2026-10-01",
  };
  for (let i = 0; i < 205; i++) {
    await store.put({
      ...base,
      key: `pending-${i}`,
      result: undefined,
      pendingPost: queued,
      lastSeenAt: now - i,
    });
  }
  assertEquals((await store.pending("topic", now)).length, 20);
  assertEquals((await other.pending("topic", now)).length, 0);
  const count = await store.prune(now, 1000);
  assertEquals(count, { count: 201, pending: 200, dropped: 5 });
  assertEquals(await store.get("expired"), undefined);
  const limited = await store.prune(now, 10);
  assertEquals(limited.count, 10);
  assertEquals((await store.get("keep"))?.result, null);
  for (const id of ["a", "b", "c"]) {
    await store.put({ ...base, key: "other-" + id, topicId: "other-topic" });
  }
  const partitioned = await store.prune(now, 1, {
    topics: { "other-topic": "secondary" },
    limits: { default: 1, secondary: 2 },
  });
  assertEquals(partitioned.count, 3);
  const retained = await Promise.all(
    ["a", "b", "c"].map((id) => store.get("other-" + id)),
  );
  assertEquals(retained.filter(Boolean).length, 2);
  const runtime = matchingRuntimeForDay(undefined, now);
  runtime.aiFailure = { id: "outage", notified: true };
  await store.saveRuntime(runtime);
  assertEquals((await store.runtime())?.aiFailure, runtime.aiFailure);
  assertEquals((await other.runtime())?.aiFailure, undefined);
  await store.put({
    ...base,
    key: "frozen",
    topicId: "frozen-topic",
    result: undefined,
    pendingPost: queued,
    attempts: 3,
    retryAt: base.expiresAt,
  });
  assertEquals(
    (await store.pending("frozen-topic", now)).map((entry) => entry.key),
    ["frozen"],
  );
  assertEquals(await store.pending("frozen-topic", base.expiresAt), []);
  await store.put({
    ...base,
    key: "insufficient",
    topicId: "insufficient-topic",
    result: undefined,
    pendingPost: queued,
    attempts: 3,
    retryAt: base.expiresAt,
    insufficient: true,
  });
  assertEquals(await store.pending("insufficient-topic", now), []);
  await store.put({
    ...base,
    key: "legacy-detail",
    topicId: "detail-topic",
    result: undefined,
    pendingPost: queued,
    attempts: 20,
    retryAt: now + 6000000,
  });
  assertEquals(
    (await store.pending("detail-topic", now)).map((entry) => entry.key),
    ["legacy-detail"],
  );
  const legacy = (await store.get("legacy-detail"))!;
  await store.put({
    ...legacy,
    attempts: 0,
    detailAttempts: 1,
    retryAt: now + 300000,
  });
  assertEquals(await store.pending("detail-topic", now), []);
  assertEquals((await store.pending("detail-topic", now + 300000)).length, 1);
  await store.put({
    ...base,
    key: "insufficient-due",
    topicId: "insufficient-topic",
    result: undefined,
    pendingPost: queued,
    attempts: 1,
    retryAt: now,
    insufficient: true,
  });
  assertEquals(
    (await store.pending("insufficient-topic", now)).map((entry) => entry.key),
    ["insufficient-due"],
  );
  const waiting = {
    ...legacy, topicId: "verification", attempts: 0, detailAttempts: 2,
    detailIncidentId: "active", retryAt: now + 600000,
  };
  for (let n = 0; n < 22; n++) {
    await store.put({ ...waiting, key: "delayed-" + n });
  }
  await other.put({ ...waiting, key: "another" });
  await store.put({ ...waiting, key: "old", detailIncidentId: "old" });
  await store.put({ ...waiting, key: "stale", expiresAt: now });
  await store.put({ ...waiting, key: "budget", detailIncidentId: undefined });
  await store.resumeDetails("active", now);
  assertEquals((await store.pending("verification", now)).length, 20);
  for (let n = 0; n < 22; n++) {
    const resumed = await store.get("delayed-" + n);
    assertEquals(resumed?.retryAt, 0);
    assertEquals(resumed?.detailAttempts, 0);
    assertEquals(resumed?.detailIncidentId, undefined);
  }
  for (const key of ["old", "stale", "budget"]) {
    assertEquals((await store.get(key))?.retryAt, waiting.retryAt);
  }
  assertEquals((await other.get("another"))?.retryAt, waiting.retryAt);
  assertEquals((await store.get("legacy-detail"))?.retryAt, now + 300000);
  assertEquals(await store.pending("insufficient-topic", now - 1), []);
}
