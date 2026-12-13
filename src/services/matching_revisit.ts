/** @file 计算按内容去重的回访增量，约束单帖回访和模型故障重试。 */
import type { RevisitState, TopicPost } from "../models.ts";
import type { MatchingSettings } from "./matching_settings.ts";
import type { MatchingRuntime } from "../storage/matching_types.ts";

/** 短指纹按最近出现顺序淘汰，避免热门帖子撑满单条缓存。 */
const maxSeen = 360;

/**
 * 生成不包含明文配置或正文的稳定指纹。
 * @param {unknown} value 可序列化资料。
 * @return {Promise<string>} SHA-256 指纹。
 */
export async function matchingHash(value: unknown): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return Array.from(
    new Uint8Array(hash),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * 判断已完成首次取数的帖子是否仍在配置的回访范围内。
 * @param {RevisitState} state 从首次判断起的累计用量。
 * @param {MatchingSettings} settings 当前匹配配置。
 * @param {number} now 本次检查时间。
 * @return {boolean} 是否允许本次回访。
 */
export function canRevisit(
  state: RevisitState,
  settings: MatchingSettings,
  now: number,
): boolean {
  return settings.revisitEnabled &&
    now - state.startedAt <= settings.revisitHours * 3600000 &&
    state.checks < settings.revisitLimit;
}

/**
 * 以字段和内容确定身份，忽略评论排序；回复同时关联主评论，避免同文跨楼串联。
 * @param {TopicPost} post 完整详情。
 * @param {string[]} [seen] 先前已完成判断的指纹。
 * @return {Promise<{delta: TopicPost; seen: string[]}>} 供预筛和分类的增量及成功后才可提交的指纹。
 */
export async function postDelta(
  post: TopicPost,
  seen?: string[],
): Promise<{ delta: TopicPost; seen: string[] }> {
  const known = new Set(seen);
  const recent = new Set<string>();
  const fields = [
    ["title", post.title],
    ["body", post.body],
    ["excerpt", post.excerpt],
    ...post.comments.map((text) => ["comment", text]),
    ...post.commentReplies.map((
      text,
      i,
    ) => ["reply", text, post.replyParents?.[i] ?? ""]),
  ];
  const hashes = await Promise.all(fields.map((field) => matchingHash(field)));
  const changed = hashes.map((hash, i) => {
    const key = hash.slice(0, 32);
    const fresh = !known.has(key) && !recent.has(key);
    if (fields[i][1]) {
      known.delete(key);
      recent.add(key);
    }
    return fresh;
  });
  const replies = changed.slice(3 + post.comments.length);
  return {
    seen: [...known, ...recent].slice(-maxSeen),
    delta: !seen ? post : {
      ...post,
      incremental: true,
      title: changed[0] ? post.title : "",
      body: changed[1] ? post.body : "",
      excerpt: changed[2] ? post.excerpt : "",
      comments: post.comments.filter((_, i) => changed[i + 3]),
      commentReplies: post.commentReplies.filter((_, i) => replies[i]),
      replyParents: post.replyParents?.filter((_, i) => replies[i]),
    },
  };
}

/**
 * 对同一配置的连续接口错误按帖延迟重试，第三次起暂停整个配置，成功时清零。
 * @param {MatchingRuntime} runtime 账号运行状态。
 * @param {string} profile 配置标识。
 * @param {string} identity 接口和凭据的指纹。
 * @param {number} now 当前时间。
 * @param {number} failures 该帖连续失败次数，零表示请求成功。
 * @return {number} 此帖最早可重试的时刻。
 */
export function recordAiAttempt(
  runtime: MatchingRuntime,
  profile: string,
  identity: string,
  now: number,
  failures: number,
): number {
  const key = "profile:" + profile;
  if (!failures) {
    if (runtime.aiPauses) delete runtime.aiPauses[key];
    return 0;
  }
  const pauses = runtime.aiPauses ??= {};
  const last = pauses[key];
  const errors = Math.min(
    6,
    (last?.identity === identity ? last.errors : 0) + 1,
  );
  const until = errors < 3
    ? 0
    : now + Math.min(60, 15 * 2 ** (errors - 3)) * 60000;
  pauses[key] = { identity, errors, until };
  return Math.max(until, now + Math.min(60, 5 * 2 ** (failures - 1)) * 60000);
}
