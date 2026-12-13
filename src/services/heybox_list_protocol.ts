/** @file 限定列表中继的查询字段与返回数据，不接受上游地址、Cookie 或业务状态。 */
import type { TopicPost } from "../models.ts";
import type { TopicListOptions } from "./topic_source.ts";

/** 允许的列表查询仅包含话题编号、条数及排序。 */
export type TopicListRequest = TopicListOptions & { topicId: string };

/**
 * 校验固定协议的列表查询，拒绝未知字段和超出界面支持范围的条数。
 * @param {unknown} value 解析后的请求正文。
 * @return {TopicListRequest} 规范查询；无效输入抛出不含原始内容的错误。
 */
export function requireTopicListRequest(value: unknown): TopicListRequest {
  const v = value as TopicListRequest;
  if (
    !v || typeof v.topicId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(v.topicId) ||
    !Number.isInteger(v.limit) || v.limit < 1 || v.limit > 500 ||
    !["publishTime", "smart", "replyTime"].includes(v.sort) ||
    Object.keys(v).some((key) => !["topicId", "limit", "sort"].includes(key))
  ) {
    throw new Error("Invalid topic list request");
  }
  return { topicId: v.topicId, limit: v.limit, sort: v.sort };
}

/**
 * 校验列表字段并重建官方帖子链接，不允许列表伪造详情完整、删除或排队状态。
 * @param {unknown} value 中继返回的列表。
 * @param {number} limit 本次请求允许的最大条数。
 * @return {TopicPost[]} 仅含展示数据的列表副本。
 */
export function requireTopicListPosts(
  value: unknown,
  limit: number,
): TopicPost[] {
  if (!Array.isArray(value) || value.length > limit) {
    throw new Error("Invalid topic list response");
  }
  const seen = new Set<string>();
  return value.map((p) => {
    if (
      !p || typeof p.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(p.id) ||
      seen.has(p.id) ||
      ![p.title, p.body, p.excerpt, p.publishedAt].every((v) =>
        typeof v === "string"
      ) ||
      ![p.comments, p.commentReplies].every((v) =>
        Array.isArray(v) && v.every((s) => typeof s === "string")
      )
    ) {
      throw new Error("Invalid topic list response");
    }
    seen.add(p.id);
    return {
      id: p.id,
      ...(typeof p.commentActivity === "string" && /^\d{0,10}\/\d{0,13}$/.test(p.commentActivity)
        ? { commentActivity: p.commentActivity } : {}),
      title: p.title,
      body: p.body,
      excerpt: p.excerpt,
      publishedAt: p.publishedAt,
      comments: [...p.comments],
      commentReplies: [...p.commentReplies],
      url: `https://www.xiaoheihe.cn/app/bbs/link/${p.id}`,
      detailsComplete: false,
    };
  });
}
