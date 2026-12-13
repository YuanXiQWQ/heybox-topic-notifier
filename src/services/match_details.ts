/** @file 按匹配位置决定详情需求、评论分页上限及回访时机。 */
import type { KeywordRule, TopicPost } from "../models.ts";
import type { MatchingEntry } from "../storage/matching_types.ts";
import { detailCacheMs } from "./heybox_detail_relay.ts";
import type { MatchingSettings } from "./matching_settings.ts";
import {
  commentPageSize,
  maxCommentPages,
  type TopicSource,
} from "./topic_source.ts";

/** 评论与回复分别截取，翻页时只考虑匹配用到的位置。 */
type Limits = Pick<MatchingSettings, "commentLimit" | "replyLimit">;

/**
 * 按匹配阶段汇总读取需求，混合模式保留关键词和 AI 所需位置的并集。
 * @param {MatchingSettings} settings 当前配置。
 * @param {KeywordRule[]} rules 话题生效的关键词。
 * @return {Limits & {details: boolean, comments: boolean, primary: boolean, replies: boolean, revisit: boolean}} 实际读取范围和回访开关。
 */
export function matchScope(settings: MatchingSettings, rules: KeywordRule[]) {
  const ai = settings.mode !== "rules";
  const locations = settings.mode === "ai"
    ? []
    : rules.flatMap((r) => r.keyword.trim() ? r.locations : []);
  const primary = (ai && settings.includeComments) ||
    locations.includes("comments");
  const replies = (ai && settings.includeReplies) ||
    locations.includes("replies");
  const details = primary || replies || (ai && settings.includeBody) ||
    locations.includes("body");
  return {
    details,
    primary,
    replies,
    comments: primary || replies,
    revisit: details && settings.revisitEnabled,
    // 未参与匹配的位置保留首屏用于详情展示，不因隐藏的上限请求额外页面。
    commentLimit: primary ? settings.commentLimit : commentPageSize,
    replyLimit: replies ? settings.replyLimit : commentPageSize,
  };
}

/**
 * 判断详情是否到期，评论活动变化时仍等待同帖短缓存失效。
 * @param {number} checked 上次成功检查的时间戳。
 * @param {number} now 当前时间戳。
 * @param {number} minutes 配置的间隔分钟数。
 * @param {string} [previous] 上次确认的评论标记。
 * @param {string} [current] 列表返回的评论标记。
 * @return {boolean} 是否应在本轮刷新。
 */
export function revisitDue(
  checked: number,
  now: number,
  minutes: number,
  previous?: string,
  current?: string,
): boolean {
  const elapsed = now - checked;
  return !Number.isFinite(checked) || elapsed >= minutes * 60000 ||
    Boolean(
      previous && current && previous !== current && elapsed >= detailCacheMs,
    );
}

/**
 * 分别限制主评论和回复，列表、规则和模型使用同一个上限。
 * @param {TopicPost} post 待匹配帖子。
 * @param {Limits} limits 主评论及回复各自的数量上限。
 * @return {TopicPost} 有界副本。
 */
export function limitComments(post: TopicPost, limits: Limits): TopicPost {
  return {
    ...post,
    comments: post.comments.slice(0, limits.commentLimit),
    commentReplies: post.commentReplies.slice(0, limits.replyLimit),
    ...(post.replyParents ? { replyParents: post.replyParents.slice(0, limits.replyLimit) } : {}),
  };
}

/**
 * 逐页走同一详情出口，后续页受限时保留有效内容及未完成状态。
 * @param {TopicSource} source 共享缓存、预算和冷却的数据源。
 * @param {TopicPost} post 列表或待处理快照。
 * @param {Limits} limits 主评论及回复各自的数量上限。
 * @param {MatchingEntry} [entry] 预算不足时暂存小型分页进度的队列条目。
 * @param {() => number} [now] 读取进度有效期的时钟。
 * @return {Promise<TopicPost>} 合并后的帖子，重复页或短页结束分页。
 */
export async function readMatchDetails(
  source: TopicSource,
  post: TopicPost,
  limits: Limits,
  entry?: MatchingEntry,
  now = Date.now,
): Promise<TopicPost> {
  if (!source.getPostDetails) return limitComments(post, limits);
  const saved = entry?.commentProgress;
  if (entry) delete entry.commentProgress;
  const resume = saved && saved.post.id === post.id &&
      saved.post.commentActivity === post.commentActivity &&
      now() - saved.startedAt < 15 * 60000
    ? saved
    : undefined;
  const first = resume?.post ?? await source.getPostDetails(post);
  if (first.id !== post.id) throw new Error("Mismatched detail post");
  let result = limitComments(first, limits);
  let last = first;
  const pages = Math.min(
    maxCommentPages,
    Math.ceil(Math.max(limits.commentLimit, limits.replyLimit) / commentPageSize),
  );
  for (let page = resume?.nextPage ?? 2; page <= pages; page++) {
    if (
      last.detailsComplete === false ||
      // 排队快照已按两个独立上限截取，不能用截取后的主评论数量判断末页。
      (page !== resume?.nextPage && last.comments.length < commentPageSize) ||
      (result.comments.length >= limits.commentLimit &&
        result.commentReplies.length >= limits.replyLimit)
    ) break;
    let next: TopicPost;
    try {
      next = await source.getPostDetails({
        ...post,
        comments: [],
        commentReplies: [],
      }, page);
    } catch {
      return { ...result, detailsComplete: false };
    }
    if (next.id !== post.id) return { ...result, detailsComplete: false };
    if (next.detailUnavailable === "deleted") return next;
    if (next.detailsComplete === false || next.detailDeferredUntil) {
      // 长轮询可能晚于两分钟缓存，避免每轮从头读取而耗尽同一个预算。
      if (
        entry && next.detailDeferredUntil && entry.pendingPost &&
        new TextEncoder().encode(JSON.stringify([entry.pendingPost, entry.seenContent, result]))
            .length < 48000
      ) {
        entry.commentProgress = {
          post: result,
          nextPage: page,
          startedAt: resume?.startedAt ?? now(),
        };
      }
      return {
        ...result,
        detailsComplete: false,
        ...(next.detailDeferredUntil
          ? { detailDeferredUntil: next.detailDeferredUntil }
          : {}),
        ...(next.detailCaptcha ? { detailCaptcha: true } : {}),
      };
    }
    if (
      next.comments.length === commentPageSize &&
      JSON.stringify(next.comments) ===
        JSON.stringify(last.comments.slice(-commentPageSize)) &&
      JSON.stringify(next.commentReplies) ===
        JSON.stringify(last.commentReplies.slice(-next.commentReplies.length))
    ) break;
    result = limitComments({
      ...result,
      comments: result.comments.concat(next.comments),
      commentReplies: result.commentReplies.concat(next.commentReplies),
      ...(result.replyParents || next.replyParents ? {
        replyParents: [
          ...(result.replyParents ?? result.commentReplies.map(() => "")),
          ...(next.replyParents ?? next.commentReplies.map(() => "")),
        ],
      } : {}),
    }, limits);
    last = next;
  }
  return result;
}
