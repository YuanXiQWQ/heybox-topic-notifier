/** @file 按杭州、Oracle、Deno 的配置顺序读取列表与详情，分别冷却并合并重复列表请求。 */
import type { TopicPost } from "../models.ts";
import type { TopicListOptions, TopicSource } from "./topic_source.ts";
import {
  type NamedTopicSource,
  withOrderedDetailFailover,
} from "./heybox_detail_failover.ts";

/** 列表短期缓存合并不同账号的同轮查询，不延长业务轮询周期。 */
const listCacheMs = 5000;
/** 限制缓存与等待队列的内存占用。 */
const maximumCachedLists = 64;
/** 每个列表出口的失败退避，不与详情的验证码状态混合。 */
type ListRoute = NamedTopicSource & { retryAt: number; failures: number };

/**
 * 创建统一的列表和详情入口；两类接口独立恢复，详情使用所有出口共享的单一预算。
 * @param {NamedTopicSource[]} configured 按优先级排列的固定出口。
 * @param {{requestsPerMinute?: number; now?: () => number}} options 详情预算、验证提醒与测试时钟。
 * @return {TopicSource} 可供所有账号共用的取数服务。
 */
export function withSourceFailover(
  configured: NamedTopicSource[],
  options: {
    requestsPerMinute?: number;
    now?: () => number;
    monitor?: ReturnType<
      typeof import("./detail_alert.ts").createDetailMonitor
    >;
  } = {},
): TopicSource {
  const details = withOrderedDetailFailover(configured, options);
  const now = options.now ?? Date.now;
  const routes: ListRoute[] = configured.map((route) => ({
    ...route,
    retryAt: 0,
    failures: 0,
  }));
  const cached = new Map<string, { expires: number; posts: TopicPost[] }>();
  const pending = new Map<string, Promise<TopicPost[]>>();
  let queue: Promise<void> = Promise.resolve();

  /**
   * 同时遵守远端返回的冷却和本机退避，冷却结束后由下一条业务请求探测恢复。
   * @param {ListRoute} route 列表出口。
   * @return {number} 最早允许重试的时间戳。
   */
  function availableAt(route: ListRoute): number {
    const seconds = route.source.listRetryAfter?.() ?? 0;
    return Math.max(
      route.retryAt,
      now() + (Number.isFinite(seconds) ? Math.max(0, seconds) * 1000 : 0),
    );
  }

  /**
   * 尝试可用出口；正常空列表直接返回，所有出口失败则抛错保留原业务故障处理。
   * @param {string} id 话题编号。
   * @param {TopicListOptions} listOptions 请求条数与排序。
   * @return {Promise<TopicPost[]>} 首个成功出口的列表。
   */
  async function read(
    id: string,
    listOptions: TopicListOptions,
  ): Promise<TopicPost[]> {
    for (const route of routes) {
      if (availableAt(route) > now()) continue;
      const started = now();
      try {
        const posts = await route.source.listLatestPosts(id, listOptions);
        route.retryAt = 0;
        route.failures = 0;
        console.info(JSON.stringify({
          event: "heybox_list_attempt",
          route: route.name,
          outcome: "success",
          count: posts.length,
          elapsedMs: now() - started,
        }));
        return posts;
      } catch {
        route.failures = Math.min(route.failures + 1, 5);
        route.retryAt = Math.max(
          availableAt(route),
          now() + Math.min(900000, 60000 * 2 ** (route.failures - 1)),
        );
        console.warn(JSON.stringify({
          event: "heybox_list_attempt",
          route: route.name,
          outcome: "unavailable",
          elapsedMs: now() - started,
          retryAt: new Date(route.retryAt).toISOString(),
        }));
      }
    }
    throw new Error("All Heybox list sources are unavailable or cooling down");
  }

  return {
    ...details,
    /**
     * 返回所有列表出口均冷却时的等待时间，不影响详情恢复。
     * @return {number} 剩余冷却秒数。
     */
    listRetryAfter: () =>
      Math.max(
        0,
        Math.ceil((Math.min(...routes.map(availableAt)) - now()) / 1000),
      ),
    /**
     * 缓存相同参数的短期结果并合并在途查询；串行执行恢复探测，限制排队数量。
     * @param {string} id 话题编号。
     * @param {TopicListOptions} listOptions 条数与排序。
     * @return {Promise<TopicPost[]>} 相互独立的列表副本。
     */
    listLatestPosts(
      id: string,
      listOptions: TopicListOptions,
    ): Promise<TopicPost[]> {
      const key = JSON.stringify([id, listOptions.limit, listOptions.sort]);
      const hit = cached.get(key);
      if (hit && hit.expires > now()) {
        return Promise.resolve(structuredClone(hit.posts));
      }
      cached.delete(key);
      let request = pending.get(key);
      if (!request) {
        if (pending.size >= 8) {
          return Promise.reject(new Error("Heybox list queue busy"));
        }
        request = queue.then(() => read(id, { ...listOptions })).then(
          (posts) => {
            cached.set(key, {
              expires: now() + listCacheMs,
              posts: structuredClone(posts),
            });
            while (cached.size > maximumCachedLists) {
              cached.delete(cached.keys().next().value!);
            }
            return posts;
          },
        ).finally(() => pending.delete(key));
        queue = request.then(() => {}, () => {});
        pending.set(key, request);
      }
      return request.then((posts) => structuredClone(posts));
    },
  };
}
