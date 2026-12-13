/**
 * @file 本文件定义话题帖子数据源需要实现的接口。
 */
import type { PollSort, TopicPost } from "../models.ts";

/**
 * 拉取话题帖子列表时使用的选项。
 */
export type TopicListOptions = {
  limit: number;
  sort: PollSort;
};

/**
 * 话题帖子数据源接口。
 */
export type TopicSource = {
  /** @return {boolean} 当前详情故障已由管理面板接管。 */
  verificationPending?(): boolean;
  /** @return {string | undefined} 需要等待验证的详情所属故障编号。 */
  verificationIncident?(): string | undefined;
  /**
   * @param {string} [name] 官方确认成功的节点。
   * @param {string} [incident] 已解除的全站验证故障。
   */
  verificationAccepted?(name?: string, incident?: string): void;
  /**
   * 读取列表来源的独立冷却，不因详情受限而停止正常列表。
   * @return {number} 剩余秒数，没有来源级限制时为零。
   */
  listRetryAfter?(): number;
  /**
   * 读取整个详情来源的剩余冷却时间；单帖不可用不触发全局冷却。
   * @return {number} 剩余秒数，没有来源级限制时为零。
   */
  detailRetryAfter?(): number;
  /**
   * 获取帖子详情与一页评论。
   * @param {TopicPost} post 列表帖子。
   * @param {number} [page] 从一开始的评论页码。
   * @return {Promise<TopicPost>} 补全后的帖子或明确的不可用状态。
   */
  getPostDetails?(post: TopicPost, page?: number): Promise<TopicPost>;
  /**
   * 拉取指定话题的最新帖子列表。
   */
  listLatestPosts(
    topicId: string,
    options: TopicListOptions,
  ): Promise<TopicPost[]>;
};

/** 每次详情读取的评论组数。 */
export const commentPageSize = 20;
/** 每帖最多读取三页，所有页共用出口预算。 */
export const maxCommentPages = 3;
