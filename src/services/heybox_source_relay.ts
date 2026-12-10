/** @file 经固定 HTTPS 或回环隧道读取列表与详情，不传递账号、数据库及通知配置。 */
import type { TopicPost } from "../models.ts";
import type { TopicListOptions, TopicSource } from "./topic_source.ts";
import {
  type DetailRelayConfig,
  readLimited,
  requireDetailRelayEndpoint,
  withDetailRelay,
} from "./heybox_detail_relay.ts";
import {
  requireTopicListPosts,
  requireTopicListRequest,
} from "./heybox_list_protocol.ts";

/**
 * 创建同一固定出口的列表和详情客户端，两种接口保留各自的故障冷却。
 * @param {DetailRelayConfig} config 固定入口、独立鉴权与可注入的传输；回环 HTTP 必须显式开启。
 * @return {TopicSource} 无数据库依赖的远程来源。
 */
export function createRemoteTopicSource(
  config: DetailRelayConfig,
): TopicSource {
  const endpoint = requireDetailRelayEndpoint(config);
  if (!["/", "/v1/details"].includes(endpoint.pathname)) {
    throw new Error("Invalid source relay path");
  }
  const fetchFn = config.fetchFn ?? fetch;
  const now = config.now ?? Date.now;
  let retryAt = 0;
  let failures = 0;
  const lists: TopicSource = {
    /**
     * 返回列表远端与传输故障共同要求的等待时间。
     * @return {number} 剩余秒数。
     */
    listRetryAfter: () => Math.max(0, Math.ceil((retryAt - now()) / 1000)),
    /**
     * 只发送话题、条数和排序；错误响应不会伪装为正常空列表。
     * @param {string} topicId 话题编号。
     * @param {TopicListOptions} options 列表参数。
     * @return {Promise<TopicPost[]>} 经过字段与长度校验的列表。
     */
    async listLatestPosts(
      topicId: string,
      options: TopicListOptions,
    ): Promise<TopicPost[]> {
      const query = requireTopicListRequest({
        topicId,
        limit: options.limit,
        sort: options.sort,
      });
      if (now() < retryAt) throw new Error("List relay cooling down");
      try {
        const response = await fetchFn(new URL("/v1/lists", endpoint), {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${config.token}`,
          },
          body: JSON.stringify(query),
        });
        if (!response.ok) {
          const seconds = Number(response.headers.get("retry-after"));
          retryAt = Math.max(
            retryAt,
            now() +
              ([401, 403, 429].includes(response.status) ? 900000 : Math.min(
                900,
                Math.max(60, Number.isFinite(seconds) ? seconds : 60),
              ) * 1000),
          );
          await response.body?.cancel();
          throw new Error("List relay unavailable");
        }
        const value = JSON.parse(await readLimited(response.body, 1024 * 1024));
        const posts = requireTopicListPosts(value?.posts, query.limit);
        failures = 0;
        retryAt = 0;
        return posts;
      } catch {
        failures = Math.min(failures + 1, 5);
        retryAt = Math.max(
          retryAt,
          now() + Math.min(900000, 60000 * 2 ** (failures - 1)),
        );
        throw new Error("List relay unavailable");
      }
    },
  };
  const detailEndpoint = new URL(endpoint);
  detailEndpoint.pathname = "/v1/details";
  return withDetailRelay(lists, { ...config, url: detailEndpoint.href });
}
