/** @file 定义用户隔离的轻量判定缓存、待处理队列、统计与租约契约。 */
import type { MatchResult, RevisitState, TopicPost } from "../models.ts";

/** 成功判定不保存正文；只有尚待处理的条目暂存有长度上限的帖子。 */
export type MatchingEntry = {
  key: string;
  topicId: string;
  postId: string;
  fingerprint: string;
  config: string;
  lastSeenAt: number;
  /** 同一配置的帖子回访进度，包含排队等待的判断。 */
  revisit?: RevisitState;
  /** 多话题共有帖子只汇总同一配置下的回访次数。 */
  revisitProfile?: string;
  /** 已经开始但因取数或模型暂不可用而未完成的回访。 */
  revisiting?: boolean;
  /** 已检查的字段与评论指纹，按最近观察顺序限量保留。 */
  seenContent?: string[];
  /** 同帖连续接口故障次数，不与模型的信息不足混用。 */
  aiErrors?: number;
  expiresAt: number;
  evaluatedAt?: number;
  detailCheckedAt?: number;
  /** 上次成功检查详情时观察到的评论活动，独立于退避与 AI 输入指纹。 */
  commentActivity?: string;
  /** 明确删除的帖子退出详情重试，内容或配置变化、缓存过期后重新核对。 */
  detailUnavailable?: "deleted";
  detailFingerprint?: string;
  result?: MatchResult | null;
  /** 模型正常返回信息不足；保持待判断，达到三次后等待内容、配置变化或过期。 */
  insufficient?: boolean;
  pendingPost?: TopicPost;
  /** 分页遇到请求预算限制时短期保留已取得的内容。 */
  commentProgress?: { post: TopicPost; nextPage: number; startedAt: number };
  /** 三次信息不足时的输入指纹，详情暂时受限时仍可复用。 */
  exhaustedFingerprint?: string;
  /** 详情获取失败次数，与模型的信息不足次数独立，最多退避十五分钟。 */
  detailAttempts?: number;
  /** 本次详情退避关联的验证故障，仅用于恢复对应的待查帖子。 */
  detailIncidentId?: string;
  /** 已完成但未命中的不完整内容指纹；同样内容不重复消费 AI，仍重试完整详情。 */
  partialFingerprint?: string;
  attempts: number;
  retryAt: number;
};

/** 列表更新速度独立于判定缓存统计，配置失效不计作新帖。 */
export type TopicActivity = {
  signature: string;
  previousIds: string[];
  startedAt: number;
  lastObservedAt: number;
  observedMs: number;
  newPosts: number;
  observations: number;
  checked: number;
  hits: number;
  ttlDays: number;
  ratePerDay: number;
  lastAdjustedAt: number;
  saturated: boolean;
};

/** 独立配置在当天消耗的调用和 token 数。 */
export type ProfileUsage = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  unknownUsage: number;
};

/** 当日用量按 UTC 日界线重置，失败请求也占用调用限额。 */
export type MatchingRuntime = {
  day: string;
  profileUsage?: Record<string, ProfileUsage>;
  /** 按配置隔离的连续故障与暂停时间，不保存接口密钥。 */
  aiPauses?: Record<string, { identity: string; errors: number; until: number }>;
  calls: number;
  hits: number;
  failures: number;
  inputTokens: number;
  outputTokens: number;
  unknownUsage: number;
  cacheCount: number;
  pendingCount: number;
  dropped: number;
  lastPrunedAt?: number;
  /** 最近一次按话题归属及配置容量清理时的策略指纹。 */
  cachePolicy?: string;
  lastError?: string;
  /** 连续 AI 失败的通知状态，跨轮询保留，成功判定或 UTC 日期变化后清除。 */
  aiFailure?: { id: string; notified: boolean; retryNotice?: boolean };
  /** 持续详情故障的独立通知状态，不混同 AI 接口故障，跨 UTC 日期保留。 */
  sourceFailure?: { id: string; notified: boolean; startedAt: number };
  topics: Record<string, TopicActivity>;
};

/** 缓存适配器由用户作用域创建，所有读写均限定在该用户内。 */
export type MatchingStore = {
  /**
   * 读取独立保存的话题观测数据。
   *
   * @param {string} topicId 话题。
   * @return {Promise<TopicActivity | undefined>} 独立保存的话题观测。
   */
  activity(topicId: string): Promise<TopicActivity | undefined>;
  /**
   * 保存话题观测数据以跨轮询估计活跃度。
   *
   * @param {string} topicId 话题。
   * @param {TopicActivity} value 观测。
   */
  saveActivity(topicId: string, value: TopicActivity): Promise<void>;
  /**
   * 原子获取或续期当前用户的轮询租约。
   *
   * @param {string} token 租约令牌。
   * @param {number} now 当前时间。
   * @return {Promise<boolean>} 是否取得或续约成功。
   */
  acquire(token: string, now: number): Promise<boolean>;
  /**
   * 仅续期仍有效且属于当前运行的租约，避免失去租约后覆盖新用量。
   *
   * @param {string} token 租约令牌。
   * @param {number} now 当前时间。
   * @return {Promise<boolean>} 是否续期成功。
   */
  renew(token: string, now: number): Promise<boolean>;
  /**
   * 仅释放属于指定令牌的轮询租约。
   *
   * @param {string} token 租约令牌。
   */
  release(token: string): Promise<void>;
  /**
   * 读取当前用户的持久化运行统计。
   *
   * @return {Promise<MatchingRuntime | undefined>} 已保存的统计。
   */
  runtime(): Promise<MatchingRuntime | undefined>;
  /**
   * 保存用量统计与不含帖子列表的话题摘要。
   *
   * @param {MatchingRuntime} value 统计快照。
   */
  saveRuntime(value: MatchingRuntime): Promise<void>;
  /**
   * 读取指定帖子键的判定缓存。
   *
   * @param {string} key 帖子缓存键。
   * @return {Promise<MatchingEntry | undefined>} 缓存条目。
   */
  get(key: string): Promise<MatchingEntry | undefined>;
  /**
   * 批量读取本账号在其它话题的判定，跳过不存在的键。
   * @param {string[]} keys 同帖的不同话题缓存键。
   * @return {Promise<MatchingEntry[]>} 已存在的缓存。
   */
  getMany(keys: string[]): Promise<MatchingEntry[]>;
  /**
   * 写入判定缓存并同步待处理索引。
   *
   * @param {MatchingEntry} entry 缓存条目。
   */
  put(entry: MatchingEntry): Promise<void>;
  /**
   * 在账号匹配租约内解除已验证故障的详情等待，保留模型用量与其它重试。
   *
   * @param {string} incident 已通过验证的故障编号。
   * @param {number} now 当前时间。
   */
  resumeDetails(incident: string, now: number): Promise<void>;
  /**
   * 读取已经到达重试时间的待处理帖子。
   *
   * @param {string} topicId 话题。
   * @param {number} now 当前时间。
   * @return {Promise<MatchingEntry[]>} 最多二十条到期待处理记录。
   */
  pending(topicId: string, now: number): Promise<MatchingEntry[]>;
  /**
   * 删除过期或超出容量的条目并返回清理统计。
   *
   * @param {number} now 当前时间。
   * @param {number} limit 默认配置缓存上限。
   * @param {object} partitions 话题归属及各配置缓存上限。
   * @return {Promise<{count: number, pending: number, dropped: number}>} 清理后的数量及丢弃的待处理数量。
   */
  prune(
    now: number,
    limit: number,
    partitions?: {
      topics: Record<string, string>;
      limits: Record<string, number>;
    },
  ): Promise<{ count: number; pending: number; dropped: number }>;
};

/** 租约长于单次请求超时，处理期间在请求前续期。 */
export const matchingLeaseMs = 120000;
