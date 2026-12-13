/** @file 编排三种匹配模式、AI 失败正则回退、连续故障通知和每日用量。 */
import type {
  AppSettings,
  KeywordRule,
  MatchRecord,
  MatchResult,
  TopicPost,
  TopicRule,
} from "../models.ts";
import type {
  MatchingEntry,
  MatchingRuntime,
  MatchingStore,
  ProfileUsage,
} from "../storage/matching_types.ts";
import {
  aiClassifierRevision,
  aiEndpoint,
  aiPostText,
  createAiMatcher,
} from "./ai_matcher.ts";
import type { createMatcher } from "./matcher.ts";
import { matchingDayMs, observeTopic } from "./matching_activity.ts";
import { counterexampleMatchDetails, normalizeMatchResult, shortAiReason } from "./match_result.ts";
import { matchingForProfile, matchingProfiles } from "./matching_profiles.ts";
import { counterexamplePrompt } from "../../static/matching-counterexample-prompt.js";
import { type MatchingSettings, normalizeMatchingSettings } from "./matching_settings.ts";
import { limitComments, matchScope, readMatchDetails, revisitDue } from "./match_details.ts";
import { commentPageSize, type TopicSource } from "./topic_source.ts";
import { canRevisit, matchingHash, postDelta, recordAiAttempt } from "./matching_revisit.ts";
export { matchingHash };

/** 每轮取数与 AI 工作时间预算；未处理帖子进入有界持久化队列。 */
const matchingRunBudgetMs = 40000;
/** 详情持续不可用十五分钟后提示账号，短暂重试不反复打扰。 */
const sourceFailureNoticeMs = 15 * 60 * 1000;

/**
 * 保留缓存状态并按 UTC 日期重置每日调用统计。
 * @param {MatchingRuntime | undefined} previous 已存统计。
 * @param {number} now 当前时间。
 * @return {MatchingRuntime} 本日统计。
 */
export function matchingRuntimeForDay(
  previous: MatchingRuntime | undefined,
  now: number,
): MatchingRuntime {
  const day = new Date(now).toISOString().slice(0, 10);
  if (previous?.day === day) return previous;
  return {
    day,
    calls: 0,
    ...(previous?.aiPauses ? { aiPauses: previous.aiPauses } : {}),
    hits: 0,
    failures: 0,
    inputTokens: 0,
    outputTokens: 0,
    unknownUsage: 0,
    cacheCount: previous?.cacheCount ?? 0,
    pendingCount: previous?.pendingCount ?? 0,
    dropped: 0,
    lastPrunedAt: previous?.lastPrunedAt,
    cachePolicy: previous?.cachePolicy,
    topics: previous?.topics ?? {},
    ...(previous?.sourceFailure
      ? { sourceFailure: previous.sourceFailure }
      : {}),
  };
}

/**
 * 获取配置当天的用量，默认配置沿用已有统计。
 * @param {MatchingRuntime} runtime 当日统计。
 * @param {string} id 配置标识。
 * @return {ProfileUsage} 可随运行快照持久化的配置用量。
 */
export function usageForProfile(
  runtime: MatchingRuntime,
  id = "default",
): ProfileUsage {
  if (id === "default") return runtime;
  runtime.profileUsage ??= {};
  if (!Object.hasOwn(runtime.profileUsage, id)) {
    Object.defineProperty(runtime.profileUsage, id, {
      value: { calls: 0, inputTokens: 0, outputTokens: 0, unknownUsage: 0 },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return runtime.profileUsage[id];
}

/**
 * 创建持有用户租约的匹配会话，重复轮询无法并发消费额度。
 * @param {AppSettings} app 应用设置。
 * @param {MatchingStore} store 用户缓存。
 * @param {ReturnType<ReturnType<typeof createMatcher>["createSession"]>} rulesMatcher 规则会话。
 * @param {TopicSource} source 帖子数据源。
 * @param {ReturnType<typeof createAiMatcher>} ai AI 分类器。
 * @param {() => number} now 可注入时钟。
 * @param {(id: string) => Promise<boolean>} sendAiFailure 无回退命中可合并时发送故障通知。
 * @param {(id: string) => Promise<boolean>} sendSourceFailure 详情持续不可用时发送独立服务通知。
 * @param {(id: string) => Promise<MatchRecord[]>} findHistory 在当前账号历史中查找旧反例的原帖。
 * @param {string} [recoveredIncident] 本轮可提前重试的验证故障编号。
 * @return {Promise<object | undefined>} 已获得租约的会话，忙碌时返回 undefined。
 */
export async function startMatchingRun(
  app: AppSettings,
  store: MatchingStore,
  rulesMatcher: ReturnType<ReturnType<typeof createMatcher>["createSession"]>,
  source: TopicSource,
  ai = createAiMatcher(),
  now = Date.now,
  sendAiFailure: (id: string) => Promise<boolean> = () =>
    Promise.resolve(false),
  sendSourceFailure: (id: string) => Promise<boolean> = () =>
    Promise.resolve(false),
  findHistory?: (id: string) => Promise<MatchRecord[]>,
  recoveredIncident?: string,
) {
  const token = crypto.randomUUID();
  if (!await store.acquire(token, now())) return undefined;
  let runtime: MatchingRuntime;
  try {
    if (recoveredIncident) await store.resumeDetails(recoveredIncident, now());
    runtime = matchingRuntimeForDay(await store.runtime(), now());
  } catch (error) {
    await store.release(token);
    throw error;
  }
  const settings = normalizeMatchingSettings(app.matching);
  const profiles = matchingProfiles(app);
  const limits = Object.fromEntries(
    profiles.map((p) => [p.id, matchingForProfile(app, p.id).cacheMaxEntries]),
  );
  const partitions = {
    topics: Object.fromEntries(
      app.topics.map((t) => [t.id, t.profileId || "default"]),
    ),
    limits,
  };
  const initialCount = runtime.cacheCount;
  const startedAt = now();
  let latestDetail: TopicPost | undefined;
  let latestEntry: MatchingEntry | undefined;
  let peerVisits: NonNullable<MatchingEntry["revisit"]>[] = [];
  /**
   * 同一帖子在每个话题保留独立判定，回访预算按配置合计。
   * @param {NonNullable<MatchingEntry["revisit"]>} visit 当前话题自己的计数。
   * @return {NonNullable<MatchingEntry["revisit"]>} 包含其它话题用量的只读快照。
   */
  function totalVisits(visit: NonNullable<MatchingEntry["revisit"]>) {
    return peerVisits.reduce((sum, peer) => ({
      startedAt: Math.min(sum.startedAt, peer.startedAt),
      checks: sum.checks + peer.checks,
    }), visit);
  }
  const identities = new Map<string, string>();
  const configs = new Map<string, string>();
  const resolvedProfiles = new Map<string, MatchingSettings>();
  /**
   * 为本轮匹配补齐旧反例的原帖，同配置的其它话题复用读取结果。
   * @param {string} id 话题关联的配置。
   * @return {Promise<MatchingSettings>} 用于请求和缓存指纹的同一份配置。
   */
  async function resolveProfile(id = "default"): Promise<MatchingSettings> {
    const cached = resolvedProfiles.get(id);
    if (cached) return cached;
    const profile = matchingForProfile(app, id);
    if (profile.mode !== "rules" && findHistory) {
      for (const item of profile.counterexamples) {
        if ((item.post && item.details) || !item.reason.trim()) continue;
        const records = await findHistory(item.id);
        const record = item.topicId
          ? records.find((r) => r.id.split(":")[0] === item.topicId)
          : records[0];
        if (record) {
          item.post ??= record.post;
          item.details ??= counterexampleMatchDetails(record);
        }
      }
    }
    resolvedProfiles.set(id, profile);
    return profile;
  }
  const visibleIds = new Map<string, Set<string>>();
  let failedThisRun = false;
  let sourceFailedThisRun = false;
  let sourceSucceededThisRun = false;
  const savedEntries = new Map<string, MatchingEntry | undefined>();
  /**
   * 持久化条目并同步缓存与待处理数量。
   *
   * @param {MatchingEntry} entry 条目。保存前后同步数量，避免每次轮询全表扫描。
   */
  async function saveEntry(entry: MatchingEntry): Promise<void> {
    const previous = savedEntries.get(entry.key);
    if (!entry.pendingPost) {
      delete entry.commentProgress;
      delete entry.revisiting;
    }
    await store.put(entry);
    if (!previous) runtime.cacheCount++;
    runtime.pendingCount += Number(Boolean(entry.pendingPost)) -
      Number(Boolean(previous?.pendingPost));
    savedEntries.set(entry.key, { ...entry });
  }
  // 已移除话题的统计不再占用运行快照，但其缓存仍按期限淘汰。
  runtime.topics = Object.fromEntries(
    Object.entries(runtime.topics).filter(([id]) =>
      app.topics.some((topic) => topic.id === id)
    ),
  );

  /**
   * 确认本次运行仍持有用户租约并延长租期。
   */
  async function renew(): Promise<void> {
    if (!await store.renew(token, now())) {
      throw new Error("Matching lease expired");
    }
  }

  /**
   * 为当前帖子执行正则回退，记录故障状态供轮询结束后与命中通知合并。
   * @param {MatchingEntry} entry 待处理缓存。
   * @param {TopicPost} post 实际可用的帖子内容。
   * @param {KeywordRule[]} rules 当前话题规则。
   * @param {string} error 脱敏错误。
   * @return {Promise<MatchResult | undefined>} 带回退标记的正则命中。
   */
  async function fallback(
    entry: MatchingEntry,
    post: TopicPost,
    rules: KeywordRule[],
    error: string,
  ): Promise<MatchResult | undefined> {
    runtime.failures++;
    failedThisRun = true;
    runtime.lastError = error;
    runtime.aiFailure ??= {
      id: `ai-failure:${crypto.randomUUID()}`,
      notified: false,
    };
    // 回退结果不充当 AI 缓存；下一轮仍先尝试模型。
    entry.attempts = 0;
    entry.retryAt = Math.max(
      entry.aiErrors ? entry.retryAt : 0,
      entry.detailAttempts ? now() + 300000 * entry.detailAttempts : 0,
    );
    delete entry.insufficient;
    const match = await rulesMatcher.findMatch(post, rules);
    if (match) delete entry.pendingPost;
    await saveEntry(entry);
    await store.saveRuntime(runtime);
    return match ? { ...match, kind: "keyword", aiFallback: true } : undefined;
  }

  return {
    /**
     * 将本次判定使用的详情交给命中记录，避免重复取数和丢失后续页。
     * @param {string} id 当前帖子编号。
     * @return {TopicPost | undefined} 本次成功读取的帖子。
     */
    matchedDetail(id: string): TopicPost | undefined {
      return latestDetail?.id === id ? latestDetail : undefined;
    },
    /**
     * 将命中前已经消耗的回访次数随记录一起保存。
     * @param {string} id 当前命中帖子。
     * @return {MatchingEntry["revisit"]} 该帖在当前配置的累计用量。
     */
    matchedRevisit(id: string): MatchingEntry["revisit"] {
      return latestEntry?.postId === id && latestEntry.revisit
        ? totalVisits(latestEntry.revisit) : undefined;
    },
    /**
     * 通知持续的详情故障，并确认 AI 故障是否已随回退命中告知。
     * @param {boolean | undefined} fallbackSent 回退通知是否受理；undefined 表示没有回退命中。
     */
    async completeNotifications(fallbackSent?: boolean): Promise<void> {
      if (source.verificationPending?.() || (sourceSucceededThisRun && !sourceFailedThisRun)) {
        delete runtime.sourceFailure;
      }
      const sourceFailure = runtime.sourceFailure;
      if (
        sourceFailure && !sourceFailure.notified &&
        now() - sourceFailure.startedAt >= sourceFailureNoticeMs
      ) {
        await renew();
        try {
          sourceFailure.notified = await sendSourceFailure(sourceFailure.id);
        } catch {
          console.warn("帖子详情故障通知投递失败，后续轮询将重试。");
        }
        await store.saveRuntime(runtime);
      }
      const failure = runtime.aiFailure;
      if (!failure || failure.notified || (!failedThisRun && !failure.retryNotice)) return;
      await renew();
      if (fallbackSent !== undefined) {
        delete failure.retryNotice;
        failure.notified = fallbackSent;
      } else {
        try {
          failure.retryNotice = true;
          failure.notified = await sendAiFailure(failure.id);
          if (failure.notified) delete failure.retryNotice;
        } catch {
          console.warn("AI 故障通知投递失败，后续轮询将重试。");
        }
      }
      await store.saveRuntime(runtime);
    },
    /**
     * 记录成功拉取的列表并追加离开窗口但尚未完成的待处理帖子。
     * @param {TopicRule} topic 话题。
     * @param {TopicPost[]} posts 实际拉取的帖子。
     * @return {Promise<TopicPost[]>} 去重后的待判断列表。
     */
    async observe(topic: TopicRule, posts: TopicPost[]): Promise<TopicPost[]> {
      await renew();
      visibleIds.set(topic.id, new Set(posts.map((post) => post.id)));
      const previous = await store.activity(topic.id);
      runtime.topics[topic.id] = observeTopic(
        previous,
        posts.map((post) => post.id),
        app.polling,
        now(),
      );
      const ids = new Set(posts.map((post) => post.id));
      const pending = await store.pending(topic.id, now());
      const current = new Map(posts.map((post) => [post.id, post]));
      const pendingIds = new Set(pending.map((entry) => entry.postId));
      return [
        ...pending.map((entry) =>
          ids.has(entry.postId)
            ? current.get(entry.postId)!
            : entry.pendingPost!
        ),
        ...posts.filter((post) => !pendingIds.has(post.id)),
      ];
    },

    /**
     * 复用判定并保留预算排队；上游详情受限时只接受已有内容的明确命中，其余待完整详情复查。
     * @param {TopicPost} post 列表帖子或待处理快照。
     * @param {TopicRule} topic 话题。
     * @param {KeywordRule[]} rules 当前话题的合并规则。
     * @return {Promise<MatchResult | undefined>} 命中结果，未命中或待处理时无结果。
     */
    async findMatch(
      post: TopicPost,
      topic: TopicRule,
      rules: KeywordRule[],
    ): Promise<MatchResult | undefined> {
      await renew();
      runtime = matchingRuntimeForDay(runtime, now());
      const settings = await resolveProfile(topic.profileId);
      latestDetail = undefined;
      const scope = matchScope(settings, rules);
      post = limitComments(post, scope);
      const profileId = topic.profileId || "default";
      const usage = usageForProfile(runtime, profileId);
      let identity = identities.get(profileId);
      if (!identity) {
        identity = await matchingHash([settings.apiUrl, settings.apiKey, settings.model]);
        identities.set(profileId, identity);
      }
      let config = configs.get(topic.id);
      if (!config) {
        const examples = settings.mode === "rules"
          ? ""
          : counterexamplePrompt(settings.counterexamples);
        config = await matchingHash([
          ...(topic.profileId && topic.profileId !== "default"
            ? [topic.profileId]
            : []),
          settings.mode === "rules" ? null : aiClassifierRevision,
          settings.mode,
          settings.apiUrl,
          settings.apiKey,
          settings.model,
          settings.prompt,
          ...(examples ? [examples] : []),
          settings.includeComments,
          ...(!settings.includeTitle || !settings.includeBody ||
              settings.includeReplies !== settings.includeComments
            ? [settings.includeTitle, settings.includeBody, settings.includeReplies]
            : []),
          ...(scope.commentLimit !== commentPageSize || scope.replyLimit !== commentPageSize
            ? [scope.commentLimit, scope.replyLimit] : []),
          settings.disableThinking,
          settings.maxInputChars,
          settings.maxOutputTokens,
          settings.mode === "ai" ? [] : rules,
        ]);
        configs.set(topic.id, config);
      }
      const key = await matchingHash([topic.id, post.id]);
      const old = await store.get(key);
      const queued = Boolean(old?.pendingPost) &&
        !visibleIds.get(topic.id)?.has(post.id);
      const fingerprint = queued ? old!.fingerprint : await matchingHash(
        settings.mode === "ai" ? aiPostText(post, settings) : [
          post.title,
          post.body,
          post.excerpt,
          post.comments,
          post.commentReplies,
        ],
      );
      savedEntries.set(key, old ? { ...old } : undefined);
      const activity = runtime.topics[topic.id];
      const timestamp = now();
      const ttl = (activity?.ttlDays ?? 7) * matchingDayMs;
      const same = old && old.config === config &&
        old.fingerprint === fingerprint;
      const live = old && old.expiresAt > timestamp;
      const continuing = live && old.config === config;
      const review = continuing && (old.result === null || old.revisiting ||
        (old.insufficient && old.attempts >= 3 && old.detailCheckedAt !== undefined));
      const entry: MatchingEntry = continuing && (same || review || old.aiErrors)
        ? { ...old, fingerprint } : {
        key,
        topicId: topic.id,
        postId: post.id,
        config,
        fingerprint,
        lastSeenAt: queued ? old!.lastSeenAt : timestamp,
        expiresAt: timestamp + ttl,
        attempts: 0,
        detailAttempts: 0,
        retryAt: 0,
      };
      // 队列重试不延长已离开真实列表的帖子寿命。
      if (visibleIds.get(topic.id)?.has(post.id)) entry.lastSeenAt = timestamp;
      latestEntry = entry;
      peerVisits = [];
      entry.revisitProfile = profileId;
      const visit = entry.revisit ??= {
        startedAt: entry.evaluatedAt ?? entry.detailCheckedAt ?? timestamp,
        checks: 0,
      };
      // 兼容共用重试计数的待处理条目，解除其过长详情退避后使用独立计数。
      if (
        entry.detailAttempts === undefined && !entry.insufficient &&
        entry.attempts > 0 && entry.result === undefined
      ) {
        entry.attempts = 0;
        entry.retryAt = 0;
        entry.detailAttempts = 0;
      }
      // 兼容把三次失败冻结至过期时间的条目，使仍有效的帖子恢复 AI 尝试。
      if (
        !entry.insufficient && entry.attempts >= 3 &&
        entry.retryAt === entry.expiresAt
      ) {
        entry.attempts = 0;
        entry.retryAt = 0;
      }
      entry.expiresAt = entry.lastSeenAt + ttl;
      const due: boolean = scope.revisit && revisitDue(
        entry.detailCheckedAt ?? NaN, timestamp, settings.revisitMinutes,
        entry.commentActivity, scope.comments ? post.commentActivity : undefined,
      );
      const rulesOnly = settings.mode === "rules";
      const reviewing = Boolean(review && scope.details);
      let seen = entry.seenContent;
      if (reviewing && (due || !same || entry.revisiting) &&
        (entry.retryAt <= timestamp || entry.insufficient) &&
        canRevisit(visit, settings, timestamp)) {
        const keys = await Promise.all(app.topics
          .filter(other => other.id !== topic.id && (other.profileId || "default") === profileId)
          .map(other => matchingHash([other.id, post.id])));
        const missing = keys.filter(key => !savedEntries.has(key));
        if (missing.length) {
          for (const peer of await store.getMany(missing)) savedEntries.set(peer.key, peer);
        }
        for (const peerKey of keys) {
          const peer = savedEntries.get(peerKey);
          if (peer?.revisitProfile !== profileId || peer.expiresAt <= timestamp || !peer.revisit) continue;
          peerVisits.push(peer.revisit);
          // 相同判断条件下，其它话题已处理的内容也无需重复送审。
          if (peer.config === config && peer.seenContent) {
            seen = [...peer.seenContent, ...seen ?? []];
          }
        }
      }
      if (reviewing && !canRevisit(totalVisits(visit), settings, timestamp)) {
        if (entry.revisiting) {
          entry.result = null;
          delete entry.pendingPost;
          delete entry.detailIncidentId;
        }
        await saveEntry(entry);
        return undefined;
      }
      if (live && entry.insufficient && entry.attempts >= 3 && (due || !same) &&
        entry.detailCheckedAt !== undefined) {
        entry.attempts = 0;
        entry.retryAt = 0;
        delete entry.insufficient;
        entry.exhaustedFingerprint = entry.detailFingerprint;
      }
      if (live && entry.insufficient && entry.attempts >= 3) {
        entry.retryAt = entry.expiresAt;
      }
      if (activity) activity.checked++;
      if (same && live && entry.detailUnavailable === "deleted") {
        await saveEntry(entry);
        return undefined;
      }
      delete entry.detailUnavailable;
      if (
        same && live && entry.result !== undefined &&
        !due
      ) {
        runtime.hits++;
        if (activity) activity.hits++;
        await saveEntry(entry);
        return entry.result
          ? normalizeMatchResult(entry.result, settings.mode)
          : undefined;
      }
      if (
        continuing && entry.result === undefined &&
        (entry.retryAt > timestamp ||
          (entry.insufficient && entry.attempts >= 3))
      ) {
        await saveEntry(entry);
        return undefined;
      }
      // 开始新的判断后，预算等待、模型退避和普通取数失败不沿用上次验证的编号。
      delete entry.detailIncidentId;
      if (!live) {
        entry.attempts = 0;
        entry.retryAt = 0;
      }
      if (rulesOnly && !reviewing) {
        const hit = await rulesMatcher.findMatch(post, rules);
        if (hit || !scope.details) {
          entry.result = hit ?? null;
          entry.evaluatedAt = timestamp;
          delete entry.pendingPost;
          await saveEntry(entry);
          return hit ? normalizeMatchResult(hit, settings.mode) : undefined;
        }
      }
      const pause = runtime.aiPauses?.["profile:" + profileId];
      const pausedUntil = pause?.identity === identity ? pause.until : 0;
      const quotaReached = !rulesOnly && usage.calls >= settings.dailyLimit;
      if (reviewing && !rulesOnly && (quotaReached || pausedUntil > timestamp) && !entry.revisiting) {
        // 尚未开始的回访留在列表中等待额度，避免挤占新帖补查队列。
        entry.fingerprint = old!.fingerprint;
        await saveEntry(entry);
        return undefined;
      }
      if (reviewing) entry.revisiting = true;
      // 队列保存原帖的有界快照，不能让模型的字段选择抹去规则匹配和展示所需的内容。
      const limited = JSON.parse(aiPostText(post, {
        ...settings, includeTitle: true, includeBody: true,
        includeComments: scope.comments, includeReplies: scope.comments,
      }));
      entry.pendingPost = {
        ...post,
        title: limited.title,
        body: limited.body,
        excerpt: limited.excerpt,
        comments: limited.comments ? limited.comments.split("\n") : [],
        commentReplies: limited.replies ? limited.replies.split("\n") : [],
        url: post.url.slice(0, 2048),
        id: post.id.slice(0, 200),
      };
      delete entry.pendingPost.replyParents;
      delete entry.pendingPost.incremental;
      entry.result = undefined;
      if (now() - startedAt >= matchingRunBudgetMs || quotaReached ||
        (!rulesOnly && pausedUntil > timestamp)) {
        entry.retryAt = quotaReached
          ? Date.parse(`${runtime.day}T00:00:00Z`) + matchingDayMs
          : Math.max(now() + 60000, rulesOnly ? 0 : pausedUntil);
        await saveEntry(entry);
        return undefined;
      }
      let detailed = post;
      let partial = false;
      try {
        if (scope.details && source.getPostDetails) {
          detailed = await readMatchDetails(
            source, post, scope, entry, now,
          );
          latestDetail = detailed;
        }
        if (detailed.detailUnavailable === "deleted") {
          entry.detailUnavailable = "deleted";
          entry.detailCheckedAt = now();
          entry.detailAttempts = 0;
          entry.attempts = 0;
          entry.retryAt = 0;
          delete entry.pendingPost;
          delete entry.insufficient;
          delete entry.partialFingerprint;
          sourceSucceededThisRun = true;
          await saveEntry(entry);
          return undefined;
        }
        if ((detailed.detailDeferredUntil ?? 0) > now()) {
          if (rulesOnly && !reviewing) {
            const hit = await rulesMatcher.findMatch(detailed, rules);
            if (hit) {
              entry.result = hit;
              entry.evaluatedAt = now();
              delete entry.pendingPost;
              await saveEntry(entry);
              return normalizeMatchResult(hit, settings.mode);
            }
          }
          entry.retryAt = detailed.detailDeferredUntil!;
          await saveEntry(entry);
          return undefined;
        }
        if (scope.details && detailed.detailsComplete === false) {
          const incident = source.verificationIncident?.();
          if (incident) entry.detailIncidentId = incident;
          // 校验失败沿用当前 catch 的错误反馈与清理路径。
          // noinspection ExceptionCaughtLocallyJS
          throw new Error("detail");
        }
      } catch {
        partial = true;
        sourceFailedThisRun = true;
        runtime.sourceFailure ??= {
          id: `source-failure:${crypto.randomUUID()}`,
          notified: false,
          startedAt: now(),
        };
        detailed = { ...detailed, detailsComplete: false };
        entry.detailAttempts = Math.min((entry.detailAttempts ?? 0) + 1, 3);
        entry.retryAt = now() + 300000 * entry.detailAttempts;
        runtime.lastError = "帖子详情获取失败，已保留待处理记录。";
      }
      // 分页等候和额度等待已提前返回。每次实际回访至多调用一次模型，重试另计。
      if (reviewing) visit.checks++;
      if (reviewing && partial) {
        await saveEntry(entry);
        return undefined;
      }
      if (!partial) {
        entry.detailAttempts = 0;
        if (scope.details && source.getPostDetails) sourceSucceededThisRun = true;
      }
      // 兼容共用详情失败计数的缓存；未得到信息不足结果的旧计数不消耗模型重试次数。
      if (!entry.insufficient) entry.attempts = 0;
      if (!partial) {
        entry.detailCheckedAt = now();
        entry.commentActivity = post.commentActivity ?? entry.commentActivity;
      }
      const update = !partial && scope.details
        ? await postDelta(detailed, reviewing ? seen : undefined)
        : undefined;
      const candidate = update?.delta ?? detailed;
      if (rulesOnly) {
        const hit = await rulesMatcher.findMatch(candidate, rules);
        if (hit || !partial) {
          entry.result = hit ?? null;
          entry.seenContent = update?.seen;
          entry.evaluatedAt = now();
          entry.retryAt = 0;
          delete entry.pendingPost;
        }
        await saveEntry(entry);
        return hit ? normalizeMatchResult(hit, settings.mode) : undefined;
      }
      const modelInput = aiPostText(candidate, settings);
      const hasInput = Object.values(JSON.parse(modelInput)).some((value) =>
        typeof value === "string" && value.trim()
      );
      const ruleMatch = hasInput && settings.mode === "hybrid"
        ? await rulesMatcher.findMatch(candidate, rules)
        : undefined;
      if (!hasInput || (settings.mode === "hybrid" && !ruleMatch)) {
        if (!partial) {
          entry.result = null;
          entry.seenContent = update?.seen;
          if (reviewing && !hasInput) {
            runtime.hits++;
            if (activity) activity.hits++;
          }
          entry.evaluatedAt = now();
          delete entry.detailFingerprint;
          delete entry.pendingPost;
        }
        await saveEntry(entry);
        return undefined;
      }
      const detailedHash = await matchingHash(modelInput);
      if (same && live && !partial && entry.exhaustedFingerprint === detailedHash) {
        entry.insufficient = true;
        entry.attempts = 3;
        entry.retryAt = entry.expiresAt;
        await saveEntry(entry);
        return undefined;
      }
      if (!partial) delete entry.exhaustedFingerprint;
      if (partial && entry.partialFingerprint === detailedHash) {
        await saveEntry(entry);
        return undefined;
      }
      if (
        same && live && old.result !== undefined &&
        old.detailFingerprint === detailedHash
      ) {
        entry.result = old.result;
        entry.seenContent = update?.seen;
        delete entry.pendingPost;
        runtime.hits++;
        if (activity) activity.hits++;
        await saveEntry(entry);
        return entry.result
          ? normalizeMatchResult(entry.result, settings.mode)
          : undefined;
      }
      entry.detailFingerprint = detailedHash;
      try {
        aiEndpoint(settings.apiUrl);
        if (!settings.apiKey || !settings.model || !settings.prompt) {
          // 校验失败沿用当前 catch 的错误反馈与清理路径。
          // noinspection ExceptionCaughtLocallyJS
          throw new Error("config");
        }
      } catch {
        return await fallback(
          entry,
          candidate,
          partial ? [] : rules,
          "请完整配置有效的 AI 接口、密钥、模型和提示词。",
        );
      }
      await renew();
      // 先持久化调用预留和短期退避，进程中断也不会立刻重复消费。
      usage.calls++;
      usage.unknownUsage++;
      if (!partial) {
        entry.attempts++;
        entry.retryAt = now() + 300000 * 2 ** (entry.attempts - 1);
      }
      await saveEntry(entry);
      await store.saveRuntime(runtime);
      const decision = await ai.classify(candidate, settings);
      usage.inputTokens += decision.inputTokens;
      usage.outputTokens += decision.outputTokens;
      if (decision.usageKnown) usage.unknownUsage--;
      if (decision.error || !decision.decision) {
        entry.aiErrors = Math.min(5, (entry.aiErrors ?? 0) + 1);
        entry.retryAt = recordAiAttempt(runtime, profileId, identity, now(), entry.aiErrors);
        return await fallback(
          entry,
          candidate,
          partial ? [] : rules,
          decision.error ?? "AI 返回的分类格式无效。",
        );
      }
      recordAiAttempt(runtime, profileId, identity, now(), 0);
      delete entry.aiErrors;
      // 合法的分类响应说明接口可用；信息不足不是服务故障，也不是未命中。
      if (!partial) runtime.lastError = undefined;
      delete runtime.aiFailure;
      if (partial && decision.decision !== "match") {
        entry.partialFingerprint = detailedHash;
        await saveEntry(entry);
        await store.saveRuntime(runtime);
        return undefined;
      }
      delete entry.partialFingerprint;
      if (decision.decision === "insufficient") {
        entry.insufficient = true;
        if (entry.attempts >= 3) {
          entry.retryAt = entry.expiresAt;
          entry.seenContent = update?.seen;
          delete entry.revisiting;
        }
        await saveEntry(entry);
        await store.saveRuntime(runtime);
        return undefined;
      } else {
        delete entry.insufficient;
        entry.seenContent = update?.seen;
        entry.result = null;
        if (decision.decision === "match") {
          const aiReason = shortAiReason(decision.reason || "符合匹配提示词");
          const location = decision.location ?? "unknown";
          entry.result = ruleMatch
            ? { ...ruleMatch, aiReason, aiLocation: location }
            : { kind: "ai", keyword: "", aiReason, location };
        }
        entry.evaluatedAt = now();
        entry.attempts = 0;
        entry.retryAt = 0;
        delete entry.pendingPost;
      }
      await saveEntry(entry);
      await store.saveRuntime(runtime);
      return entry.result
        ? normalizeMatchResult(entry.result, settings.mode)
        : undefined;
    },

    /** 保存统计、清理过期和超量缓存，并释放本次租约。 */
    async close(): Promise<void> {
      try {
        await renew();
        for (const topic of app.topics) {
          const activity = runtime.topics[topic.id];
          if (
            activity?.previousIds.length ||
            activity?.lastObservedAt >= startedAt
          ) await store.saveActivity(topic.id, activity);
        }
        const cachePolicy = await matchingHash(partitions);
        const newEntriesMayExceedLimit = runtime.cacheCount > initialCount &&
          runtime.cacheCount > Math.min(...Object.values(limits));
        if (
          !runtime.lastPrunedAt || now() - runtime.lastPrunedAt >= 3600000 ||
          runtime.cachePolicy !== cachePolicy || newEntriesMayExceedLimit ||
          runtime.pendingCount > 200
        ) {
          const counts = await store.prune(
            now(),
            settings.cacheMaxEntries,
            profiles.length > 1 ? partitions : undefined,
          );
          runtime.cacheCount = counts.count;
          runtime.pendingCount = counts.pending;
          runtime.dropped += counts.dropped;
          runtime.lastPrunedAt = now();
          runtime.cachePolicy = cachePolicy;
        }
        await store.saveRuntime(runtime);
      } finally {
        await store.release(token);
      }
    },
  };
}
