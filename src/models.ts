/**
 * @file 本文件定义应用共享的数据模型类型。
 */
import type { Locale } from "./locales/types.ts";
import type { MatchingSettings } from "./services/matching_settings.ts";
import type {
  NotificationEmailService,
  NotificationWebhookService,
} from "./notification_services.ts";

/**
 * 关键词可匹配的位置。
 */
export type MatchLocation = "title" | "body" | "comments" | "replies";

/**
 * 关键词规则。
 */
export type KeywordRule = {
  caseSensitive?: boolean;
  keyword: string;
  locations: MatchLocation[];
  useRegex?: boolean;
};

/**
 * 小黑盒话题规则。
 */
export type TopicRule = {
  /** 缺省时使用默认匹配配置。 */
  profileId?: string;
  enabled: boolean;
  id: string;
  keywordRules: KeywordRule[];
  note: string;
};

/**
 * 当前正在编辑关键词的目标。
 */
export type KeywordTarget = "common" | string;

/**
 * 话题帖子排序方式。
 */
export type PollSort = "publishTime" | "smart" | "replyTime";

/**
 * 轮询间隔单位。
 */
export type PollIntervalUnit =
  | "second"
  | "minute"
  | "hour"
  | "day"
  | "week"
  | "month";

/**
 * 轮询设置。
 */
export type PollingSettings = {
  /** 自动保存的分时段草稿及当前设备时区，无效行不参与调度。 */
  schedule?: import("../static/polling-schedule-core.js").PollingSchedule;
  enabled: boolean;
  intervalStartedAt?: string;
  intervalUnit: PollIntervalUnit;
  intervalValue: number;
  postLimit: number;
  sort: PollSort;
};

/**
 * 应用设置。
 */
export type AppSettings = {
  /** 省略时使用关键词规则模式，不发送 AI 请求。 */
  matching?: MatchingSettings;
  /** 按用户排序保存的匹配配置。 */
  matchingProfiles?: import("./services/matching_profiles.ts").MatchingProfile[];
  activeKeywordTarget: KeywordTarget;
  commonKeywordRules: KeywordRule[];
  darkMode: boolean;
  locale: Locale;
  notificationEmailAddress: string;
  notificationEmailApiToken: string;
  notificationEmailApiUrl: string;
  notificationEmailFrom: string;
  notificationEmailService: NotificationEmailService;
  notificationProvider: "disabled" | "email" | "webhook";
  notificationPushPlusToken: string;
  notificationServerChanSendKey: string;
  notificationSmtpHost: string;
  notificationSmtpPassword: string;
  notificationSmtpPort: number;
  notificationSmtpSecure: boolean;
  notificationSmtpUsername: string;
  notificationWebhookService: NotificationWebhookService;
  notificationWebhookUrl: string;
  notificationWxPusherSpt: string;
  polling: PollingSettings;
  themeColor: string;
  topics: TopicRule[];
};

/**
 * 小黑盒话题帖子。
 */
export type TopicPost = {
  /** 话题列表提供的评论数量和最近回复时间，用于识别需要重新检查的帖子。 */
  commentActivity?: string;
  /** 详情请求是否取得完整正文；失败时禁止把信息缺失作为 AI 未命中缓存。 */
  detailsComplete?: boolean;
  /** 上游明确确认内容已删除；不将验证码、空响应或网络故障视为删除。 */
  detailUnavailable?: "deleted";
  /** 仅在私有详情链路传递，外层调度消费后不写入帖子。 */
  detailCaptcha?: boolean;
  /** 本机请求预算要求的最早重试时间；排队不代表上游故障。 */
  detailDeferredUntil?: number;
  body: string;
  /** 与回复对应的主评论摘要，只用作增量分类的上下文。 */
  replyParents?: string[];
  /** 只在送入分类器的临时副本中标记增量内容。 */
  incremental?: boolean;
  commentReplies: string[];
  comments: string[];
  excerpt: string;
  id: string;
  publishedAt: string;
  title: string;
  url: string;
};

/**
 * 命中结果的位置；AI 可依据摘要判断，无法确认位置时使用 unknown。
 */
export type MatchResultLocation = MatchLocation | "excerpt" | "unknown";

/**
 * 匹配结果；纯 AI 原因单独保存，关键词模式保留实际规则及位置。
 */
export type MatchResult = {
  /** 当前命中来自 AI 失败后的正则回退，通知须展示回退说明。 */
  aiFallback?: boolean;
  /** 未带类型的持久化记录由展示兼容逻辑读取。 */
  kind?: "keyword" | "ai";
  aiReason?: string;
  /** 混合模式中 AI 判定的位置，独立于正则命中的位置。 */
  aiLocation?: MatchResultLocation;
  keyword: string;
  location: MatchResultLocation;
};

/** 帖子在匹配配置下的累计回访用量。 */
export type RevisitState = { startedAt: number; checks: number };

/**
 * 关键词或 AI 命中记录。
 */
export type MatchRecord = MatchResult & {
  completedAt?: string;
  /** 帖子详情最近一次刷新时间；用于限制已命中帖子重抓详情的频率。 */
  detailRefreshedAt?: string;
  /** 从首次判断起累计的详情回访，不随命中或日期切换重置。 */
  revisit?: RevisitState;
  id: string;
  matchedAt: string;
  notifiedAt?: string;
  post: TopicPost;
};

/**
 * 应用运行状态。
 */
export type AppState = {
  lastPollAt?: string;
  latestMatch?: MatchRecord;
  totalMatches: number;
};

/**
 * 仪表盘快照数据。
 */
export type DashboardSnapshot = {
  pendingMatches: MatchRecord[];
  settings: AppSettings;
  state: AppState;
};

/**
 * 认证身份提供方。
 */
export type AuthIdentityProvider = "email" | "google";

/**
 * 主登录方式。
 */
export type PrimaryAuthMethod = "email" | "google" | "passkey" | "password";

/**
 * 二次验证方式。
 */
export type SecondFactorMethod = "email" | "passkey" | "recoveryCode" | "totp";

/**
 * 认证事件方式。
 */
export type AuthenticationEventMethod =
  | "email_otp"
  | "google"
  | "passkey"
  | "password"
  | "recovery_code"
  | "totp";

/**
 * 认证事件用途。
 */
export type AuthenticationEventPurpose =
  | "primary_login"
  | "reauth"
  | "recovery_codes"
  | "second_factor";

/**
 * 邮箱验证码用途。
 */
export type EmailVerificationPurpose =
  | "email_binding"
  | "primary_login"
  | "reauth"
  | "second_factor";

/**
 * Passkey challenge 用途。
 */
export type PasskeyChallengePurpose =
  | "passkey_registration"
  | "primary_login"
  | "reauth"
  | "second_factor";

/**
 * 用户账号信息。
 */
export type UserAccount = {
  /** 服务端账号身份；缺失或未知值按普通用户处理。 */
  role?: "user" | "admin" | "superadmin";
  /** 权限变更版本，防止旧管理表单覆盖新权限。 */
  roleVersion?: number;
  authVersion?: number;
  createdAt: string;
  displayName?: string;
  /**
   * 显示名称是否仍跟随 Google 账号。
   *
   * 为 true 时 Google 登录会把 Google 资料里的名称同步到 displayName；
   * 未设置或为 false 时 displayName 由用户或注册流程决定，Google 登录不会覆盖。
   */
  displayNameFromGoogle?: boolean;
  emailVerified?: boolean;
  id: string;
  passwordHash?: string;
  passwordIterations?: number;
  passwordSalt?: string;
  primaryEmail?: string;
  username: string;
};

/** 用户上传的头像二进制数据。 */
export type UserAvatar = {
  contentType: "image/gif" | "image/jpeg" | "image/png" | "image/webp";
  data: Uint8Array;
  updatedAt: string;
  userId: string;
};

/**
 * 独立密码凭证。
 */
export type PasswordCredential = {
  passwordHash: string;
  passwordIterations: number;
  passwordSalt: string;
  updatedAt: string;
  userId: string;
};

/**
 * 外部或邮箱身份绑定。
 */
export type AuthIdentity = {
  createdAt: string;
  email?: string;
  emailVerified?: boolean;
  provider: AuthIdentityProvider;
  providerUserId: string;
  userId: string;
};

/**
 * 已绑定邮箱凭证。
 */
export type EmailCredential = {
  createdAt: string;
  email: string;
  lastVerifiedAt?: string;
  userId: string;
  verified: boolean;
};

/**
 * 待完成的邮箱验证码挑战。
 */
export type PendingEmailVerification = {
  attempts: number;
  codeHash: string;
  createdAt: string;
  email: string;
  expiresAt: string;
  id: string;
  purpose: EmailVerificationPurpose;
  userId?: string;
};

/**
 * 待完成的 Passkey challenge。
 */
export type PendingPasskeyChallenge = {
  allowedCredentialIds: string[];
  attempts: number;
  challenge: string;
  createdAt: string;
  expiresAt: string;
  id: string;
  purpose: PasskeyChallengePurpose;
  userId?: string;
};

/**
 * Passkey 凭证。
 */
export type PasskeyCredential = {
  backedUp?: boolean;
  counter: number;
  createdAt: string;
  credentialId: string;
  label?: string;
  lastUsedAt?: string;
  publicKey: string;
  transports?: string[];
  userId: string;
};

/**
 * Authenticator 动态验证码凭证。
 */
export type TotpCredential = {
  credentialId?: string;
  enabledAt: string;
  label?: string;
  recoveryCodeHashes: string[];
  secretEncrypted: string;
  userId: string;
};

/**
 * 等待用户首次查看的一次性恢复码。
 */
export type PendingRecoveryCodeReveal = {
  codes: string[];
  expiresAt: string;
  id: string;
  userId: string;
};

/**
 * 用户安全设置。
 */
export type UserSecuritySettings = {
  preferredSecondFactor?: Exclude<SecondFactorMethod, "recoveryCode">;
  twoFactorEnabled: boolean;
  userId: string;
};

/**
 * 待完成的二次验证挑战。
 */
export type PendingMfaChallenge = {
  allowedMethods: SecondFactorMethod[];
  attempts: number;
  createdAt: string;
  expiresAt: string;
  id: string;
  primaryMethod: PrimaryAuthMethod;
  userId: string;
};

/**
 * 认证事件记录。
 */
export type AuthenticationEvent = {
  authenticatedAt: string;
  method: AuthenticationEventMethod;
  purpose: AuthenticationEventPurpose;
  strength: "normal" | "strong";
  userId: string;
};

/**
 * 用户登录会话。
 */
export type UserSession = {
  createdAt: string;
  expiresAt: string;
  tokenHash: string;
  userId: string;
  username: string;
};
