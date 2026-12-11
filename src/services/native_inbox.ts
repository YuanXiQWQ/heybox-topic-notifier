/** @file 补取前按权威工作区过滤已处理帖子，保留原始分页游标。 */
import { sessionTokenHash } from "../auth/session.ts";
import type { UserStorage } from "../storage/types.ts";

/**
 * 返回仍需提醒的帖子及独立服务通知。旧命中通知指向工作区，过滤项也由批次游标确认。
 * @param {UserStorage} storage 当前账号的存储。
 * @param {string | undefined} after 已消费游标，省略时只初始化。
 * @param {()=>Promise<boolean>} [allowVerification] 验证通知当前是否允许投递。
 * @return {Promise<object>} 已过滤事件、原始末尾游标和后续分页标志。
 */
export async function readActiveNativeNotifications(
  storage: UserStorage,
  after?: string,
  allowVerification?: () => Promise<boolean>,
) {
  if (!storage.nativeNotifications) {
    throw new Error("Notifications unavailable");
  }
  let batch = await storage.nativeNotifications.read(after);
  const matches = batch.events.filter((event) =>
    event.kind === "match" || (!event.kind && event.path === "/history")
  );
  /** @param {typeof batch.events[number]} event 通知。 @return {boolean} 是否为管理员通知。 */
  const restricted = (event: typeof batch.events[number]) =>
    event.path?.startsWith("/admin");
  let permitted: boolean | undefined;
  if (batch.events.some(restricted)) {
    permitted = await allowVerification?.() ?? false;
  }
  if (!matches.length && permitted !== false) {
    return { ...batch, hasMore: batch.events.length === 100 };
  }
  const references = storage.listPendingMatchReferences
    ? await storage.listPendingMatchReferences()
    : (await storage.listPendingMatches()).map((record) => ({
      id: record.id,
      postId: record.post.id,
    }));
  const ids = new Set(references.map((record) => record.id));
  // 未携带记录标识的持久事件使用记录摘要与当前工作区匹配。
  const legacyIds =
    batch.events.length === 100 || matches.some((event) => !event.kind)
      ? new Set(await Promise.all([...ids].map(sessionTokenHash)))
      : new Set<string>();
  /** @param {typeof batch.events[number]} event 已保存的事件。 @return {boolean} 是否仍应提醒。 */
  const isActive = (event: typeof batch.events[number]) =>
    restricted(event)
      ? permitted === true
      : event.kind === "match"
      ? ids.has(event.matchId ?? "")
      : event.kind === "service" || event.path !== "/history" ||
        legacyIds.has(event.id);
  let active = batch.events.filter(isActive);
  // 只确认可见事件的旧客户端也必须能越过整页已处理记录。
  while (!active.length && batch.events.length === 100) {
    const next = await storage.nativeNotifications.read(batch.cursor);
    if (next.events.length && next.cursor <= batch.cursor) {
      throw new Error("Notification cursor did not advance");
    }
    batch = next;
    if (permitted === undefined && batch.events.some(restricted)) {
      permitted = await allowVerification?.() ?? false;
    }
    active = batch.events.filter(isActive);
  }
  return {
    events: active.map((event) =>
      event.path === "/history" && event.kind !== "service"
        ? { ...event, path: "/" }
        : event
    ),
    cursor: batch.cursor,
    hasMore: batch.events.length === 100,
  };
}
