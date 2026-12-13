/**
 * @file 本文件定义多语言模块共享的类型。
 */
/**
 * 应用支持的语言标识。
 */
export const locales = [
  "zh-CN",
  "zh-TW",
  "zh-HK",
  "zh-MO",
  "zh-SG",
  "en-US",
  "en-CA",
  "en-GB",
  "ja-JP",
  "ko-KR",
  "fr-FR",
  "de-DE",
  "es-ES",
  "it-IT",
  "pt-BR",
  "pt-PT",
  "ru-RU",
  "ar-SA",
  "hi-IN",
  "bn-BD",
  "fa-IR",
  "he-IL",
  "ur-PK",
  "vi-VN",
  "th-TH",
  "id-ID",
  "tr-TR",
] as const;

/**
 * 应用支持的语言标识类型。
 */
export type Locale = typeof locales[number];

/**
 * 支持的语言标识集合。
 */
const localeSet: ReadonlySet<string> = new Set(locales);

/**
 * 使用从右到左书写方向的语言列表。
 */
export const rtlLocales = ["ar-SA", "fa-IR", "he-IL", "ur-PK"] as const;

/**
 * 使用从右到左书写方向的语言集合。
 */
const rtlLocaleSet: ReadonlySet<string> = new Set(rtlLocales);

/**
 * 判断语言值是否为应用支持的语言。
 *
 * @param value 待判断的语言值。
 * @return 是支持语言时返回 true。
 */
export function isLocale(value: string | undefined): value is Locale {
  return typeof value === "string" && localeSet.has(value);
}

/**
 * 判断语言是否使用从右到左书写方向。
 *
 * @param locale 语言标识。
 * @return 使用从右到左书写方向时返回 true。
 */
export function isRtlLocale(locale: Locale): boolean {
  return rtlLocaleSet.has(locale);
}

/**
 * 应用所有可翻译文案字段的结构。
 */
export type Messages = {
  verificationTitle: string;
  verificationBody: string;
  verificationMinutes: string;
  verificationRounds: string;
  verificationAny: string;
  verificationAll: string;
  verificationDuration: string;
  verificationStart: string;
  verificationEnded: string;
  verificationError: string;
  verificationLoading: string;
  scheduleCalendar: string;
  scheduleGregorian: string;
  scheduleLunar: string;
  scheduleEra: string;
  scheduleCE: string;
  scheduleROC: string;
  scheduleGanzhi: string;
  scheduleLeapMonth: string;
  scheduleAbsoluteYear: string;
  scheduleChooseYear: string;
  scheduleYear: string;
  scheduleMonth: string;
  scheduleDay: string;
  schedulePaused: string;
  scheduleIntervalOutsideRange: string;
  scheduleTitle: string;
  scheduleEnabled: string;
  scheduleCovered: string;
  scheduleRange: string;
  scheduleStart: string;
  scheduleEnd: string;
  scheduleClear: string;
  scheduleClearConfirm: string;
  scheduleIncomplete: string;
  scheduleAdd: string;
  scheduleRemove: string;
  adminRateLimited: string;
  adminEmailVerified: string;
  adminPanel: string;
  adminUsers: string;
  roleUser: string;
  roleAdmin: string;
  roleSuperadmin: string;
  accountRole: string;
  invitationCode: string;
  invitationEmpty: string;
  invitationGenerate: string;
  invitationCount: string;
  invitationExpires: string;
  invitationNote: string;
  invitationAvailable: string;
  invitationUsed: string;
  invitationRevoked: string;
  invitationExpired: string;
  invitationRevoke: string;
  adminUserAdd: string;
  adminUserDelete: string;
  adminDeleteConfirm: string;
  adminConfirmIdentity: string;
  adminAccessDenied: string;
  adminConflict: string;
  adminSaved: string;
  invitationInvalid: string;
  adminCreatedAt: string;
  adminUserId: string;
  invitationUsedAt: string;
  adminInputInvalid: string;
  notificationTestNoChannels: string;
  applicationNotifications: string;
  applicationNotificationsUnsupported: string;
  applicationNotificationsUnavailable: string;
  applicationNotificationsUnconfigured: string;
  applicationNotificationsLoading: string;
  applicationNotificationsRetry: string;
  applicationNotificationsBackgroundUnavailable: string;
  applicationNotificationsDenied: string;
  aboutProject: string;
  aboutDescription: string;
  aboutSummary: string;
  projectVersion: string;
  projectRepository: string;
  projectLicense: string;
  installApplication: string;
  applicationNotReleased: string;
  applicationDownloadFailed: string;
  matchingAdvanced: string;
  matchingExamples: string;
  exampleFromHistory: string;
  exampleSearch: string;
  exampleAllTopics: string;
  exampleReason: string;
  exampleAdd: string;
  exampleHistoryError: string;
  examplePostUnavailable: string;
  matchingCompany: string;
  matchingCustom: string;
  matchingSearchCompany: string;
  matchingSearchModel: string;
  matchingLoading: string;
  matchingNoModels: string;
  matchingModelsError: string;
  matchingModelCredentials: string;
  matchingTitle: string;
  profileDefault: string;
  profileName: string;
  profileTopics: string;
  profileApplied: string;
  profileCopy: string;
  profileCopySuffix: string;
  profileAdd: string;
  selectAllRows: string;
  profileNew: string;
  matchingMode: string;
  matchingRules: string;
  matchingAi: string;
  matchingHybrid: string;
  matchingRulesHint: string;
  matchingAiHint: string;
  matchingHybridHint: string;
  matchingApiUrl: string;
  matchingApiUrlHint: string;
  matchingApiKey: string;
  matchingModel: string;
  matchingPrompt: string;
  matchingCommentLimit: string;
  matchingReplyLimit: string;
  matchingRevisitEnabled: string;
  matchingRevisitMinutes: string;
  matchingRevisitHours: string;
  matchingRevisitLimit: string;
  matchingThinking: string;
  matchingThinkingHint: string;
  matchingDailyLimit: string;
  matchingInputLimit: string;
  matchingOutputLimit: string;
  matchingCacheLimit: string;
  matchingCacheHint: string;
  matchingInputPrice: string;
  matchingOutputPrice: string;
  matchingPriceHint: string;
  matchingUsage: string;
  matchingCalls: string;
  matchingHits: string;
  matchingFailures: string;
  matchingTokens: string;
  matchingCost: string;
  matchingUnknown: string;
  matchingCache: string;
  matchingEntries: string;
  matchingPending: string;
  matchingDropped: string;
  matchingQueueHint: string;
  matchingActivity: string;
  matchingDays: string;
  matchingObserving: string;
  matchingSaturated: string;
  matchingNoActivity: string;
  matchingLimitReached: string;
  matchingUsageHint: string;

  appName: string;
  /**
   * 邮箱验证码邮件主题模板，可使用 {appName} 和 {emailCodeLabel} 占位符。
   */
  emailVerificationEmailSubjectTemplate?: string;
  /**
   * 邮箱验证码邮件正文模板，可使用 {appName}、{emailCodeLabel}、{code} 和 {expiresIn} 占位符。
   */
  emailVerificationEmailTextTemplate?: string;
  accountConfirmPassword: string;
  accountCurrentPassword: string;
  accountCancel: string;
  accountAvatar: string;
  accountAvatarAlt: string;
  accountAvatarChoose: string;
  accountAvatarSelect: string;
  accountAvatarClearDecorations: string;
  accountAvatarConfirm: string;
  accountAvatarCrop: string;
  accountAvatarUploadFailed: string;
  accountAvatarUploading: string;
  accountAvatarZoom: string;
  accountDisplayName: string;
  accountDisplayNameInvalid: string;
  accountEdit: string;
  accountEditDisplayName: string;
  accountEditPassword: string;
  accountEditUsername: string;
  accountEmail: string;
  accountEmailCode: string;
  accountEmailCodeFailed: string;
  accountEmailCodeInvalid: string;
  accountEmailCodeRequired: string;
  accountEmailCodeSent: string;
  accountEmailInvalid: string;
  accountEmailSendCode: string;
  accountEmailSendingCode: string;
  accountEmailUpdated: string;
  accountEmailVerificationExpired: string;
  accountEmailVerificationMissing: string;
  accountGoogle: string;
  accountGoogleAlreadyBound: string;
  accountGoogleBind: string;
  accountGoogleBindFailed: string;
  accountGoogleBinding: string;
  accountGoogleBound: string;
  accountGoogleBoundEmail: string;
  accountGoogleConflict: string;
  accountGoogleNotBound: string;
  accountGoogleUnavailable: string;
  accountGoogleUnbind: string;
  accountGoogleUnbound: string;
  accountLoginMethods: string;
  accountSecondFactorEmail: string;
  accountSecondFactorPasskey: string;
  accountSecondFactorRecoveryCode: string;
  accountSecondFactorTotp: string;
  accountNewPassword: string;
  accountNotFound: string;
  accountPasswordConfirmationMismatch: string;
  accountPasswordCurrentInvalid: string;
  accountPasswordMinLength: string;
  accountPasswordUnchanged: string;
  accountPasswordConfigured: string;
  accountPasswordNotConfigured: string;
  accountPasswordVerified: string;
  accountPasswordVerificationRequired: string;
  accountPasskeyAdd: string;
  accountPasskeyBind: string;
  accountPasskeyBindFailed: string;
  accountPasskeyBinding: string;
  accountPasskeyBound: string;
  accountPasskeyBoundCount: string;
  accountPasskeyCreatedAt: string;
  accountPasskeyCredentials: string;
  accountPasskeyDelete: string;
  accountPasskeyDeleted: string;
  accountPasskeyLabel: string;
  accountPasskeyLabelPlaceholder: string;
  accountPasskeyLastUsedAt: string;
  accountPasskeyNeverUsed: string;
  accountPasskeyNoCredentials: string;
  accountPasskeyNotFound: string;
  accountPasskeySettings: string;
  accountPasskeyUnsupported: string;
  accountReauthEmailCodeSent: string;
  accountReauthEmailResend: string;
  accountReauthFailed: string;
  accountReauthPasskeyVerifying: string;
  accountReauthReady: string;
  accountReauthRequired: string;
  accountReauthStatus: string;
  accountReauthUnavailable: string;
  accountReauthVerified: string;
  accountReauthVerify: string;
  accountRecoveryCodes: string;
  accountRecoveryCodesCount: string;
  accountRecoveryCodesDownload: string;
  accountRecoveryCodesDownloadFailed: string;
  accountRecoveryCodesGenerate: string;
  accountRecoveryCodesGenerateFailed: string;
  accountRecoveryCodesGenerateIntro: string;
  accountRecoveryCodesGenerating: string;
  accountRecoveryCodesNewIntro: string;
  accountRecoveryCodesRegenerate: string;
  accountRecoveryCodesRegenerateIntro: string;
  accountRecoveryCodesRegenerating: string;
  accountRecoveryCodesSaveHint: string;
  accountRecoveryCodesUnavailable: string;
  accountSave: string;
  accountSettings: string;
  accountTotpBind: string;
  accountTotpBoundCount: string;
  accountTotpCode: string;
  accountTotpConfigMissing: string;
  accountTotpCopyFailed: string;
  accountTotpCopyKey: string;
  accountTotpCopySuccess: string;
  accountTotpCredentials: string;
  accountTotpDelete: string;
  accountTotpDeleted: string;
  accountTotpInvalid: string;
  accountTotpLabel: string;
  accountTotpLabelPlaceholder: string;
  accountTotpManualKey: string;
  accountTotpNoCredentials: string;
  accountTotpNotFound: string;
  accountTotpQrCode: string;
  accountTotpSettings: string;
  accountTotpSetupIntro: string;
  accountTotpUpdated: string;
  accountTotpVerify: string;
  accountTwoFactorDisabled: string;
  accountTwoFactorEnabled: string;
  accountTwoFactorPreferred: string;
  accountTwoFactorPreferredUnavailable: string;
  accountTwoFactorToggle: string;
  accountTwoFactorUnavailable: string;
  accountTwoFactorUpdated: string;
  accountTwoStepSettings: string;
  accountUpdated: string;
  accountUseCurrentPassword: string;
  accountUsername: string;
  accountUsernameExists: string;
  accountUsernameInvalid: string;
  authConfirmPassword: string;
  authCreateAccount: string;
  authDisplayName: string;
  authDisplayNameInvalid: string;
  authEmail: string;
  authEmailCode: string;
  authEmailCodeFailed: string;
  authEmailCodeInvalid: string;
  authEmailCodeRequired: string;
  authEmailCodeSent: string;
  authEmailInvalid: string;
  authEmailSendCode: string;
  authEmailSendingCode: string;
  authExistingAccountLogin: string;
  authForgotPassword: string;
  authGoogleInvalid: string;
  authGoogleUnavailable: string;
  authHumanVerificationRequired: string;
  authInvalidCredentials: string;
  authLanguage: string;
  authLogin: string;
  authLoginRateLimited: string;
  authPasskeyFailed: string;
  authPasskeyLogin: string;
  authPasskeySigningIn: string;
  authPasskeyUnsupported: string;
  authPasskeyVerify: string;
  authOtherLoginMethods: string;
  authUseEmailCodeLogin: string;
  authUsePasswordLogin: string;
  authMfaChooseMethod: string;
  authMfaExpired: string;
  authMfaInvalid: string;
  authMfaMethodUnavailable: string;
  authMfaRequired: string;
  authMfaTitle: string;
  authMfaUnavailable: string;
  authMfaUseRecoveryCode: string;
  authMfaVerify: string;
  authNavigation: string;
  authPassword: string;
  authPasswordConfirmationMismatch: string;
  authPasswordMinLength: string;
  authRegister: string;
  authUsername: string;
  authUsernameOrEmail: string;
  authUsernameExists: string;
  authUsernameInvalid: string;
  allRows: string;
  autoSaveError: string;
  autoSaveSaved: string;
  restoreMatch: string;
  desktopCloseWindow: string;
  desktopCloseMinimize: string;
  desktopCloseQuit: string;
  desktopLaunchAtLogin: string;
  desktopResetWindow: string;
  desktopResetWindowAction: string;
  desktopAutoUpdate: string;
  applicationBadge: string;
  checkUpdate: string;
  updateAvailable: string;
  updateDownload: string;
  updateLater: string;
  updateReady: string;
  updateRestart: string;
  updateCurrent: string;
  updateFailed: string;
  updateChecking: string;
  updateDownloading: string;
  updateDevelopment: string;
  nativeLoginTitle: string;
  nativeLoginApproved: string;
  autoSaveSaving: string;
  completeMatch: string;
  commonTopic: string;
  configureSecretLink: string;
  dashboardTitle: string;
  darkMode: string;
  deleteMatch: string;
  emptyHistory: string;
  emptyPendingPosts: string;
  filter: string;
  filterAll: string;
  filterCustom: string;
  filterDay: string;
  filterFrom: string;
  filterHour: string;
  filterRange: string;
  filterTo: string;
  filterWeek: string;
  dragRow: string;
  editSecret: string;
  historyTitle: string;
  keywordCaseSensitive: string;
  keywordRegex: string;
  keywords: string;
  lastPoll: string;
  latestMatch: string;
  locale: string;
  matchBody: string;
  matchComments: string;
  matchDetailKeyword: string;
  matchDetailLocation: string;
  matchDetailMatched: string;
  matchDetailPublished: string;
  matchDetailAi: string;
  matchExcerpt: string;
  matchUnknown: string;
  matchingTestConnection: string;
  matchingTesting: string;
  matchingConnected: string;
  matchingConnectionFailed: string;
  matchingConnectionLimit: string;
  matchingConnectionBusy: string;
  matchDetails: string;
  matchLocationHeader: string;
  matchReplies: string;
  matchTitle: string;
  matchedKeyword: string;
  navDashboard: string;
  navBack: string;
  navAccountMenu: string;
  navHistory: string;
  navLogout: string;
  navSettings: string;
  nextPoll: string;
  notFoundAction: string;
  notFoundDescription: string;
  notFoundTitle: string;
  notificationDisabled: string;
  notificationEmailAddress: string;
  notificationEmail: string;
  notificationEmailApi: string;
  notificationEmailApiToken: string;
  notificationEmailApiUrl: string;
  notificationEmailFrom: string;
  notificationEmailService: string;
  notificationEmailSmtp: string;
  notificationMoreMatches: string;
  notificationAiFailureTitle: string;
  notificationSourceFailureTitle: string;
  notificationSourceFailureBody: string;
  notificationAiFailureBody: string;
  notificationAiFallback: string;
  notificationBatchTitle: string;
  notificationProvider: string;
  notificationPushPlus: string;
  notificationPushPlusToken: string;
  notificationServerChan: string;
  notificationServerChanSendKey: string;
  notificationSettings: string;
  notificationSmtpHost: string;
  notificationSmtpPassword: string;
  notificationSmtpPort: string;
  notificationSmtpSecure: string;
  notificationSmtpUsername: string;
  notificationSimulatedPostContent: string;
  notificationSimulatedPostTitle: string;
  notificationTestKeyword: string;
  notificationTestPostContent: string;
  notificationTestPostTitle: string;
  notificationTestTitle: string;
  notificationWebhook: string;
  notificationWebhookCustom: string;
  notificationWebhookService: string;
  notificationWebhookUrl: string;
  notificationWxPusher: string;
  notificationWxPusherSpt: string;
  globalSettings: string;
  pageSize: string;
  pollEnabled: string;
  pollInterval: string;
  pollIntervalDay: string;
  pollIntervalHour: string;
  pollIntervalMinute: string;
  pollIntervalMonth: string;
  pollIntervalSecond: string;
  pollIntervalSubMinuteHint: string;
  pollIntervalTooShort: string;
  pollIntervalWeek: string;
  pollingSettings: string;
  pollPostLimit: string;
  pollSort: string;
  pollSortPublishTime: string;
  pollSortReplyTime: string;
  pollSortSmart: string;
  postSettings: string;
  postContent: string;
  postTitle: string;
  publishedAt: string;
  relativeDaysAgo: string;
  relativeHoursAgo: string;
  relativeJustNow: string;
  relativeMinutesAgo: string;
  relativeSecondsAgo: string;
  relativeYesterdayAt: string;
  matchedAt: string;
  runNow: string;
  saveSettings: string;
  selectKeywordToDelete: string;
  selectMatchToComplete: string;
  selectMatchToDelete: string;
  selectTopicToDelete: string;
  settingsTitle: string;
  simulateMatch: string;
  testNotify: string;
  testNotifyBackToSettings: string;
  testNotifyErrorTitle: string;
  testNotifyFailed: string;
  testNotifySending: string;
  testNotifySent: string;
  testNotifyViewError: string;
  theme: string;
  topic: string;
  topicEnabled: string;
  topicKeywords: string;
  topicNote: string;
  topicId: string;
  totalMatches: string;
  pendingPosts: string;
};
