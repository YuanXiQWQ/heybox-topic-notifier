/** @file 持久保存私有列表入口的限制状态，重启或迁机不能提前重试同一固定身份。 */
import type { TopicListOptions, TopicSource } from "./topic_source.ts";
import type { TopicPost } from "../models.ts";

/** 与文件实现解耦的列表冷却检查点。 */
export type ListRetryCheckpoint = {
  retryAt: number;
  persist: (retryAt: number) => Promise<void>;
};

/**
 * 请求前保存中断保护，正常结束后保存真实冷却；写入失败时停止所有后续列表请求。
 * @param {TopicSource} source 固定身份的列表与详情来源。
 * @param {ListRetryCheckpoint} checkpoint 已独占的持久检查点。
 * @param {() => number} now 时钟。
 * @return {TopicSource} 详情不变、列表可恢复的数据源。
 */
export function withPersistentListRetry(
  source: TopicSource,
  checkpoint: ListRetryCheckpoint,
  now: () => number = Date.now,
): TopicSource {
  let retryAt = checkpoint.retryAt;
  let failed = false;
  let queue: Promise<void> = Promise.resolve();
  let pending = 0;
  /**
   * 同步保存期限，失败后保持关闭状态，不能以成功响应掩盖持久化错误。
   * @param {number} deadline 冷却截止时间。
   * @return {Promise<void>} 检查点已落盘。
   */
  async function persist(deadline: number): Promise<void> {
    try {
      await checkpoint.persist(deadline);
    } catch {
      failed = true;
      throw new Error("List retry checkpoint unavailable");
    }
  }
  return {
    ...source,
    /**
     * 返回持久限制与源接口当前限制中较长的等待时间。
     * @return {number} 剩余秒数；状态不可写时保持不可用。
     */
    listRetryAfter: () =>
      failed ? 900 : Math.max(
        0,
        Math.ceil((retryAt - now()) / 1000),
        source.listRetryAfter?.() ?? 0,
      ),
    /**
     * 串行访问列表，保证检查点与当前请求一一对应；进程中断仍保留保护期限。
     * @param {string} id 话题编号。
     * @param {TopicListOptions} options 条数与排序。
     * @return {Promise<TopicPost[]>} 成功列表或保留冷却的错误。
     */
    listLatestPosts(
      id: string,
      options: TopicListOptions,
    ): Promise<TopicPost[]> {
      if (pending >= 8) {
        return Promise.reject(new Error("List retry queue busy"));
      }
      pending++;
      const snapshot = { ...options };
      const result = queue.then(async () => {
        if (failed || now() < retryAt || (source.listRetryAfter?.() ?? 0) > 0) {
          throw new Error("List source cooling down");
        }
        await persist(now() + 930000);
        try {
          const posts = await source.listLatestPosts(id, snapshot);
          await persist(0);
          retryAt = 0;
          return posts;
        } catch {
          const seconds = source.listRetryAfter?.() ?? 60;
          retryAt = Math.max(
            retryAt,
            now() +
              (Number.isFinite(seconds) ? Math.max(60, seconds) : 900) * 1000,
          );
          if (!failed) await persist(retryAt);
          throw new Error("List source unavailable");
        }
      }).finally(() => pending--);
      queue = result.then(() => {}, () => {});
      return result;
    },
  };
}
