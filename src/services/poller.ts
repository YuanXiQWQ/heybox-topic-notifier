/**
 * @file 本文件负责轮询话题帖子、执行规则或 AI 匹配并触发通知。
 */
import { resolvePolling } from "../../static/polling-schedule-core.js";
import { isAdministrator } from "../auth/roles.ts";
import type { PollingSettings } from "../models.ts";
import type { AppSettings, MatchRecord, MatchResult } from "../models.ts";
import type { MatchedPostIndexEntry, Storage } from "../storage/types.ts";
import type { createMatcher } from "./matcher.ts";
import type { createNotifier } from "./notifier.ts";
import { limitComments, matchScope, readMatchDetails, revisitDue } from "./match_details.ts";
import type { TopicSource } from "./topic_source.ts";
import { canRevisit } from "./matching_revisit.ts";
import { startMatchingRun } from "./matching_engine.ts";
import { matchingForProfile } from "./matching_profiles.ts";
import { createAiMatcher } from "./ai_matcher.ts";
import type { ServiceNotification } from "./service_notification.ts";

type PollStorage = Pick<
  Storage,
  | "getSettings"
  | "matching"
  | "listMatchedPostIndex"
  | "listMatchesForPost"
  | "markMatchNotified"
  | "saveMatch"
  | "setLastPollAt"
  | "userId"
  | "notificationOutbox"
>;

/** 支持按账号选择应用通知设备的通知器契约。 */
type PollNotifier = {
  /**
   * 使用命中通知相同的通道投递独立服务消息。
   * @param {ServiceNotification} notification 服务消息。
   * @param {AppSettings} settings 用户设置。
   * @param {string | undefined} userId 所属账号。
   * @return {ReturnType<ReturnType<typeof createNotifier>["sendMatches"]>} 投递结果。
   */
  sendService?(
    notification: ServiceNotification,
    settings: AppSettings,
    userId?: string,
  ): ReturnType<ReturnType<typeof createNotifier>["sendMatches"]>;
  /**
   * 发送新命中，并使用所属账号选择应用通知设备。
   * @param {MatchRecord[]} records 新命中。
   * @param {AppSettings} settings 用户设置。
   * @param {string | undefined} userId 账号 ID。
   * @return {ReturnType<ReturnType<typeof createNotifier>["sendMatches"]>} 投递结果。
   */
  sendMatches(
    records: MatchRecord[],
    settings: AppSettings,
    userId?: string,
  ): ReturnType<ReturnType<typeof createNotifier>["sendMatches"]>;
};

type PollerDependencies = {
  ai?: ReturnType<typeof createAiMatcher>;
  matcher: ReturnType<typeof createMatcher>;
  notifier: PollNotifier;
  source: TopicSource;
  storage: Storage;
};

/**
 * 创建话题轮询器；未完成的详情刷新保留已有正文和刷新时间，供后续轮询重试。
 *
 * @param {PollerDependencies} dependencies 匹配、通知、数据源和存储依赖。
 * @return {object} 支持正式轮询和模拟记录的轮询器。
 */
export function createPoller(
  { matcher, notifier, source, storage, ai = createAiMatcher() }:
    PollerDependencies,
) {
  return {
    /**
     * 保存并通知一组外部构造的命中记录。
     *
     * @param {MatchRecord[]} records 命中记录。
     * @param {PollStorage} runStorage 本次操作使用的用户存储。
     * @param {AppSettings} runSettings 本次操作使用的应用设置。
     * @return {Promise<void>} 记录和通知完成后的 Promise。
     */
    async recordMatches(
      records: MatchRecord[],
      runStorage: PollStorage = storage,
      runSettings?: AppSettings,
    ): Promise<void> {
      const settings = runSettings ?? await runStorage.getSettings();
      await saveAndNotifyMatches(runStorage, notifier, records, settings);
    },

    /**
     * 按当前有效时段轮询并匹配，普通详情故障只通知受影响的普通账号，验证提醒由全站监控处理。
     *
     * @param {PollStorage} runStorage 本次轮询使用的用户存储。
     * @param {AppSettings} runSettings 调度时已确定生效时段的设置快照。
     * @param {string} [recoveredIncident] 验证补查时解除对应故障的详情等待。
     * @return {Promise<void>} 本次轮询完成后的 Promise。
     */
    async runOnce(
      runStorage: PollStorage = storage,
      runSettings?: AppSettings,
      recoveredIncident?: string,
    ): Promise<void> {
      const base = runSettings ?? await runStorage.getSettings();
      const settings = runSettings ??
        {
          ...base,
          polling: resolvePolling(base.polling).polling as PollingSettings,
        };
      const enabledTopics = settings.topics.filter((topic) =>
        topic.enabled && topic.id.trim()
      );
      const matchedPostIndex = new Map<string, MatchedPostIndexEntry>();
      const indexedPostIds = new Set<string>();
      const matchedRecords: MatchRecord[] = [];
      const matchedPostIds = new Set<string>();
      const runAt = new Date().toISOString();
      const matching = matcher.createSession();
      let cached: Awaited<ReturnType<typeof startMatchingRun>>;

      try {
        if (runStorage.matching) {
          cached = await startMatchingRun(
            settings,
            runStorage.matching,
            matching,
            source,
            ai,
            Date.now,
            async (id) => {
              if (!notifier.sendService) return false;
              const { aiFailureNotification } = await import(
                "./service_notification.ts"
              );
              return (await notifier.sendService(
                aiFailureNotification(id, settings),
                settings,
                runStorage.userId,
              )).sent;
            },
            async (id) => {
              if (!notifier.sendService) return false;
              // 投递前读取当前角色，覆盖故障期间提权和升级前已持久化的待发提醒。
              if (runStorage.userId) {
                const account = await storage.getAccountById(runStorage.userId);
                if (!account || isAdministrator(account)) return false;
              }
              const { sourceFailureNotification } = await import(
                "./service_notification.ts"
              );
              return (await notifier.sendService(
                sourceFailureNotification(id, settings),
                settings,
                runStorage.userId,
              )).sent;
            },
            (id) => runStorage.listMatchesForPost(id),
            recoveredIncident,
          );
          if (!cached) return;
        } else if (
          enabledTopics.some((topic) =>
            matchingForProfile(settings, topic.profileId).mode !== "rules"
          )
        ) {
          throw new Error("AI matching requires persistent cache storage");
        }
        for (const topic of enabledTopics) {
          let posts = await source.listLatestPosts(topic.id, {
            limit: settings.polling.postLimit,
            sort: settings.polling.sort,
          });
          if (cached) posts = await cached.observe(topic, posts);
          const postIds = [...new Set(posts.map((post) => post.id))]
            .filter((id) => !indexedPostIds.has(id));
          if (postIds.length > 0) {
            for (
              const entry of await runStorage.listMatchedPostIndex(postIds)
            ) {
              matchedPostIndex.set(entry.postId, { ...entry });
            }
            for (const id of postIds) indexedPostIds.add(id);
          }
          const keywordRules = [
            ...settings.commonKeywordRules,
            ...topic.keywordRules,
          ];

          const profile = matchingForProfile(settings, topic.profileId);
          const scope = matchScope(profile, keywordRules);

          for (const post of posts) {
            const matchedPost = matchedPostIndex.get(post.id);

            if (matchedPost) {
              if (
                !matchedPost.detailRefreshedAt || (scope.revisit && revisitDue(
                  Date.parse(matchedPost.detailRefreshedAt ?? ""), Date.parse(runAt),
                  profile.revisitMinutes, matchedPost.commentActivity,
                  scope.comments ? post.commentActivity : undefined,
                ))
              ) {
                // 已命中只刷新详情，不再调用 AI。索引能确定停止时不再读取整条历史。
                if (matchedPost.detailRefreshedAt && matchedPost.revisit &&
                  !canRevisit(matchedPost.revisit, profile, Date.parse(runAt))) continue;
                const records = await runStorage.listMatchesForPost(post.id);
                if (!records.length) continue;
                const visit = matchedPost.revisit ?? records[0].revisit ?? {
                  startedAt: Date.parse(records[0].matchedAt) || Date.parse(runAt),
                  checks: 0,
                };
                // 缺少索引进度时按命中时间判断，首次补全失败仍允许重试。
                if (matchedPost.detailRefreshedAt && !matchedPost.revisit && !canRevisit(
                  visit, profile, Date.parse(runAt),
                )) continue;
                const refreshedPost = await readMatchDetails(source, post, scope);
                if (
                  refreshedPost.detailsComplete === false &&
                  refreshedPost.detailUnavailable !== "deleted"
                ) continue;
                matchedPost.revisit = {
                  ...visit, checks: visit.checks + Number(Boolean(matchedPost.detailRefreshedAt)),
                };
                await refreshMatchedPostRecords(
                  runStorage,
                  records,
                  refreshedPost,
                  runAt,
                  matchedPost.revisit,
                );
                matchedPost.detailRefreshedAt = runAt;
                matchedPost.commentActivity = post.commentActivity;
              }
              continue;
            }

            let details: MatchRecord["post"] | undefined;
            let match = cached
              ? await cached.findMatch(post, topic, keywordRules)
              : await matching.findMatch(limitComments(post, scope), keywordRules);
            if (!cached && !match && scope.details && source.getPostDetails) {
              details = await readMatchDetails(source, post, scope);
              match = await matching.findMatch(details, keywordRules);
            }
            if (!match || matchedPostIds.has(post.id)) {
              continue;
            }

            const detailedPost = details ?? cached?.matchedDetail(post.id) ??
              await readMatchDetails(source, post, scope);
            if (detailedPost.detailUnavailable === "deleted") continue;
            const result: MatchResult = match;
            const record: MatchRecord = {
              detailRefreshedAt: detailedPost.detailsComplete === false
                ? undefined
                : runAt,
              id: `${topic.id}:${detailedPost.id}:${
                result.kind === "ai" ? "ai" : match.keyword
              }:${match.location}`,
              ...match,
              kind: result.kind ?? "keyword",
              matchedAt: runAt,
              revisit: cached?.matchedRevisit(post.id) ?? { startedAt: Date.parse(runAt), checks: 0 },
              post: detailedPost,
            };

            await saveMatchRecord(runStorage, record);
            matchedRecords.push(record);
            matchedPostIds.add(record.post.id);
            matchedPostIndex.set(record.post.id, {
              detailRefreshedAt: record.detailRefreshedAt,
              revisit: record.revisit,
              commentActivity: post.commentActivity,
              postId: record.post.id,
            });
          }
        }

        const hasFallback = matchedRecords.some((record) => record.aiFallback);
        let matchesSent = false;
        try {
          matchesSent = await notifyMatchedRecords(
            runStorage,
            notifier,
            matchedRecords,
            settings,
          );
        } finally {
          // 帖子查询和记录保存已经完成时，即使通知失败也要推进轮询倒计时。
          try {
            await cached?.completeNotifications(
              hasFallback ? matchesSent : undefined,
            );
          } finally {
            await runStorage.setLastPollAt(new Date().toISOString());
          }
        }
      } finally {
        matching.close();
        await cached?.close();
      }
    },
  };
}

/**
 * 保存新命中并交给该账号的通知通道。
 * @param {PollStorage} storage 用户存储。
 * @param {PollNotifier} notifier 通知器。
 * @param {MatchRecord[]} records 新命中。
 * @param {AppSettings} settings 用户配置。
 */
async function saveAndNotifyMatches(
  storage: PollStorage,
  notifier: PollNotifier,
  records: MatchRecord[],
  settings: AppSettings,
): Promise<void> {
  for (const record of records) {
    await saveMatchRecord(storage, record);
  }

  await notifyMatchedRecords(storage, notifier, records, settings);
}

/**
 * 保存新命中，支持的存储在同一事务内创建持久投递任务。
 * @param {Pick<PollStorage, "saveMatch">} storage 用户存储。
 * @param {MatchRecord} record 新命中记录。
 */
async function saveMatchRecord(
  storage: Pick<PollStorage, "saveMatch">,
  record: MatchRecord,
): Promise<void> {
  await storage.saveMatch(record, { notify: true });
}

/**
 * 向所属账号发送新命中，并记录至少一个通道受理通知的时间。
 * @param {Pick<PollStorage, "markMatchNotified" | "userId" | "notificationOutbox">} storage 用户存储，持久队列独立确认各条记录。
 * @param {PollNotifier} notifier 通知器。
 * @param {MatchRecord[]} records 新命中。
 * @param {AppSettings} settings 通知设置。
 * @return {Promise<boolean>} 是否至少一个通道受理命中通知。
 */
async function notifyMatchedRecords(
  storage: Pick<
    PollStorage,
    "markMatchNotified" | "userId" | "notificationOutbox"
  >,
  notifier: PollNotifier,
  records: MatchRecord[],
  settings: AppSettings,
): Promise<boolean> {
  if (records.length === 0) {
    return false;
  }

  const result = await notifier.sendMatches(records, settings, storage.userId);
  const notifiedAt = new Date().toISOString();

  for (const record of records) {
    if (result.sent && !storage.notificationOutbox) {
      await storage.markMatchNotified(record.id, notifiedAt);
    }
  }
  return result.sent;
}

/**
 * 刷新已命中记录及检查时间；明确删除时保留已有正文，不反复请求删除内容。
 *
 * @param {Pick<PollStorage, "saveMatch">} storage 目标存储。
 * @param {MatchRecord[]} records 该帖子的已有命中记录。
 * @param {TopicPost} post 最新帖子详情。
 * @param {string} refreshedAt 本次刷新时间。
 * @param {NonNullable<MatchRecord["revisit"]>} revisit 帖子累计回访进度。
 */
async function refreshMatchedPostRecords(
  storage: Pick<PollStorage, "saveMatch">,
  records: MatchRecord[],
  post: MatchRecord["post"],
  refreshedAt: string,
  revisit: NonNullable<MatchRecord["revisit"]>,
): Promise<void> {
  for (const record of records) {
    await storage.saveMatch({
      ...record,
      detailRefreshedAt: refreshedAt,
      revisit,
      post: post.detailUnavailable === "deleted" ? record.post : post,
    });
  }
}
