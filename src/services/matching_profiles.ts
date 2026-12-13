/** @file 按稳定配置标识关联话题，让模型、提示词与高级限制随配置生效。 */
import type { AppSettings } from "../models.ts";
import {
  type MatchingSettings,
  normalizeMatchingSettings,
} from "./matching_settings.ts";

/** 默认配置使用账号的 matching 字段，兼容单配置客户端。 */
export type MatchingProfile = {
  id: string;
  name: string;
  options?: MatchingSettings;
};

/**
 * 返回有序的配置列表，保留默认入口并留空其名称以供设备本地化显示。
 * @param {AppSettings} app 账号设置。
 * @return {MatchingProfile[]} 具有默认入口的列表。
 */
export function matchingProfiles(app: AppSettings): MatchingProfile[] {
  const profiles = app.matchingProfiles ?? [];
  return profiles.some((p) => p.id === "default")
    ? profiles.map((p) => p.id === "default" && p.name ? { ...p, name: "" } : p)
    : [{ id: "default", name: "" }, ...profiles];
}

/**
 * 读取指定配置，找不到关联时使用默认配置。
 * @param {AppSettings} app 账号设置。
 * @param {string} id 配置标识。
 * @return {MatchingSettings} 话题实际使用的设置。
 */
export function matchingForProfile(
  app: AppSettings,
  id?: string,
): MatchingSettings {
  const profile = id && id !== "default"
    ? app.matchingProfiles?.find((p) => p.id === id)
    : undefined;
  return normalizeMatchingSettings({
    ...app.matching,
    ...profile?.options,
    // 单开关配置的回复跟随本配置的评论选择，不能继承另一套配置的开关。
    ...(profile?.options && profile.options.includeReplies === undefined
      ? { includeReplies: profile.options.includeComments === true } : {}),
    ...(profile?.options ? {
      replyLimit: profile.options.replyLimit ?? profile.options.commentLimit,
      revisitEnabled: profile.options.revisitEnabled ?? true,
      revisitHours: profile.options.revisitHours,
      revisitLimit: profile.options.revisitLimit,
    } : {}),
    counterexamples: profile
      ? profile.options?.counterexamples
      : app.matching?.counterexamples,
  });
}
