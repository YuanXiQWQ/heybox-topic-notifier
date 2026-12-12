/**
 * @file 本文件负责注册和调度话题轮询定时任务。
 */
import { resolvePolling } from "../static/polling-schedule-core.js";
import type { AppContext } from "./services/app_context.ts";
import type { PollingSettings } from "./models.ts";
import type { PollScheduleEntry, Storage } from "./storage/types.ts";
import type { createPoller } from "./services/poller.ts";

/** 调度器依赖的存储与轮询执行能力。 */
type SchedulerContext = {
  storage: Storage;
  monitor?: Pick<
    ReturnType<typeof import("./services/detail_alert.ts").createDetailMonitor>,
    "begin" | "flush"
  >;
  poller: Pick<ReturnType<typeof createPoller>, "runOnce">;
};

/** 手动、定时和验证补查共享的轮询参数。 */
type PollArguments = Parameters<SchedulerContext["poller"]["runOnce"]>;

/**
 * 本地环境轮询调度器检查间隔。
 */
const pollSchedulerTickMs = 1000;
/**
 * Deno Deploy Cron 运行频率。
 */
export const deployCronSchedule = "* * * * *";
/**
 * 允许运行 Deno Deploy Cron 的 timeline 集合。
 */
const deployCronAllowedTimelines = new Set(["production", "git-branch/dev"]);

/**
 * 本地定时器注册依赖。
 */
type CronRegistrationOptions = {
  isDenoDeploy?: () => boolean;
  setInterval?: typeof setInterval;
};

/**
 * 创建轮询调度器。
 *
 * @param {SchedulerContext} context 调度器依赖的轮询器和存储。
 * @return {object} 轮询调度器。
 */
export function createPollScheduler(
  context: SchedulerContext,
) {
  /**
   * 当前正在轮询的用户 ID 集合。
   */
  const pollingUserIds = new Set<string>();
  /** 已实际开始的取数任务，和仅在检查设置的账号区分开。 */
  const inFlight = new Map<string, Promise<void>>();
  /**
   * 各用户最近一次调度开始时间。
   */
  const lastPollStartedAtByUserId = new Map<string, number>();
  /** 已开始的轮询所属时段，避免跨边界完成的旧轮询吞掉新时段。 */
  const lastPollKeyByUserId = new Map<string, string>();
  let scheduling = false;
  let stopping = false;
  /** 管理员确认后只补查一次，正在运行的账号先完成原轮次。 */
  const recoveries = new Set<string>();
  let recovering: string | undefined;
  /** 等待后台及接口发起的调度任务全部结束的关闭回调。 */
  const idleWaiters = new Set<() => void>();

  return {
    /**
     * 排入补查，验证页面无需等待所有账号取数和匹配。
     *
     * @param {string} incident 已确认恢复的故障。
     */
    recover(incident: string): void {
      if (stopping || recovering === incident) return;
      recoveries.add(incident);
      notifyIdle();
    },
    /**
     * 手动查询不受定时开关限制，和补查共用账号并发保护。
     *
     * @param {PollArguments[0]} [storage] 当前账号存储。
     * @return {Promise<void>} 手动请求完成，重复点击复用在途请求。
     */
    runManual(storage?: PollArguments[0]): Promise<void> {
      if (stopping) return Promise.resolve();
      return run(storage?.userId ?? "default", storage);
    },
    /**
     * 执行一次调度检查。
     *
     * @return {Promise<boolean>} 本次检查是否触发过轮询。
     */
    async tick(): Promise<boolean> {
      if (stopping || scheduling || recoveries.size) return false;
      scheduling = true;
      try {
        context.monitor?.begin();
        const schedule = await context.storage.listPollSchedule?.();
        let didPoll = false;
        if (schedule) {
          for (const entry of schedule) {
            if (recoveries.size) break;
            didPoll = await tickUser(entry.userId, entry) || didPoll;
          }
        } else {
          for (const userId of await pollableUserIds(context.storage)) {
            if (recoveries.size) break;
            didPoll = await tickUser(userId) || didPoll;
          }
        }
        return didPoll;
      } finally {
        await finishRound();
      }
    },

    /**
     * 执行指定用户的一次调度检查。
     *
     * @param {string} userId 用户 ID。
     * @return {Promise<boolean>} 该用户是否执行了轮询。
     */
    tickUser,
    /**
     * 禁止新调度并等待正在执行的任务落盘，供受控重启使用。
     * @return {Promise<void>} 所有本调度器任务结束后的 Promise。
     */
    stop(): Promise<void> {
      stopping = true;
      return !scheduling && pollingUserIds.size === 0 && !inFlight.size
        ? Promise.resolve()
        : new Promise((resolve) => {
          idleWaiters.add(resolve);
        });
    },
  };

  /**
   * 同一账号只执行一轮取数，后续手动点击复用结果。
   *
   * @param {string} userId 账号标识。
   * @param {PollArguments} args 取数任务参数。
   * @return {Promise<void>} 取数与持久化完成。
   */
  function run(userId: string, ...args: PollArguments): Promise<void> {
    const running = inFlight.get(userId);
    if (running) return running;
    const work = Promise.resolve().then(() => context.poller.runOnce(...args))
      .finally(() => {
        inFlight.delete(userId);
        notifyIdle();
      });
    inFlight.set(userId, work);
    return work;
  }

  /** 结束本轮共用的验证统计，发生存储错误时也允许后续调度继续。 */
  async function finishRound(): Promise<void> {
    try {
      await context.monitor?.flush();
    } finally {
      recovering = undefined;
      scheduling = false;
      notifyIdle();
    }
  }

  /**
   * 按账号串行补查，逐个重读设置以尊重补查期间的暂停和时段变更。
   *
   * @param {string} incident 已通过验证的故障编号。
   */
  async function runRecovery(incident: string): Promise<void> {
    scheduling = true;
    recovering = incident;
    try {
      context.monitor?.begin();
      for (const userId of await pollableUserIds(context.storage)) {
        await tickUser(userId, undefined, incident);
      }
    } finally {
      await finishRound();
    }
  }

  /** 在现有轮询释放账号后启动补查，关闭时仅唤醒等待者。 */
  function notifyIdle(): void {
    if (scheduling || pollingUserIds.size) return;
    const incident = recoveries.values().next().value;
    if (!stopping && incident) {
      recoveries.delete(incident);
      void runRecovery(incident).catch(() => {
        console.error("验证后补查调度失败，后续按正常轮询重试。");
      });
      return;
    }
    if (inFlight.size) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }

  /**
   * 按当前时段检查指定用户，跳过暂停时段，进入轮询时段时立即调度，未覆盖时间使用默认参数。
   *
   * @param {string} userId 用户 ID。
   * @param {PollScheduleEntry | undefined} snapshot 同一次调度已读取的账号快照。
   * @param {string} [incident] 内部补查只跳过间隔等待，保留开关与时段限制。
   * @return {Promise<boolean>} 该用户是否执行了轮询。
   */
  async function tickUser(
    userId: string,
    snapshot?: PollScheduleEntry,
    incident?: string,
  ): Promise<boolean> {
    if (
      stopping || pollingUserIds.has(userId) ||
      (!incident && (recovering || recoveries.size || inFlight.has(userId)))
    ) {
      return false;
    }

    pollingUserIds.add(userId);
    try {
      const storage = storageForUser(context.storage, userId);
      let settings = snapshot?.settings ?? await storage.getSettings();
      // 确认前开始的请求可能仍在写入该故障的退避，等其释放租约后重读开关。
      while (incident && inFlight.has(userId)) {
        await inFlight.get(userId)!.catch(() => {});
        settings = await storage.getSettings();
      }
      if (stopping) return false;
      if (!settings.polling.enabled) {
        lastPollStartedAtByUserId.delete(userId);
        lastPollKeyByUserId.delete(userId);
        return false;
      }

      const lastPollAt = incident ? undefined : snapshot
        ? snapshot.lastPollAt
        : await storage.getLastPollAt();
      const now = new Date();
      const effective = resolvePolling(settings.polling, now);
      if (!(effective.polling as PollingSettings).enabled) {
        lastPollKeyByUserId.set(userId, effective.key);
        return false;
      }
      const previous = Math.max(
        lastPollStartedAtByUserId.get(userId) ?? 0,
        Date.parse(lastPollAt ?? "") || 0,
      );
      const previousKey = lastPollKeyByUserId.get(userId) ??
        (previous > 0
          ? resolvePolling(settings.polling, new Date(previous)).key
          : undefined);
      const entered = previousKey !== undefined &&
        effective.key !== previousKey;
      if (
        !incident && !entered && !shouldPollFromLastStart(
          lastPollStartedAtByUserId.get(userId),
          lastPollAt,
          effective.polling as PollingSettings,
          now,
        )
      ) {
        return false;
      }

      lastPollStartedAtByUserId.set(userId, now.getTime());
      lastPollKeyByUserId.set(userId, effective.key);
      await run(
        userId,
        storage,
        effective.polling === settings.polling
          ? settings
          : { ...settings, polling: effective.polling as PollingSettings },
        incident,
      );
      return true;
    } catch (error) {
      console.error(`Scheduled poll failed for user ${userId}`, error);
      return false;
    } finally {
      pollingUserIds.delete(userId);
      notifyIdle();
    }
  }
}

/**
 * 获取需要参与轮询的用户 ID 列表。
 *
 * @param storage 应用存储。
 * @return 可轮询用户 ID 列表。
 */
async function pollableUserIds(
  storage: AppContext["storage"],
): Promise<string[]> {
  if ("listAccounts" in storage) {
    return (await storage.listAccounts()).map((account) => account.id);
  }

  return ["default"];
}

/**
 * 获取指定用户作用域的存储。
 *
 * @param storage 应用存储。
 * @param {string} userId 用户 ID。
 * @return 用户作用域存储。
 */
function storageForUser(storage: AppContext["storage"], userId: string) {
  return "forUser" in storage ? storage.forUser(userId) : storage;
}

/**
 * 注册运行环境对应的轮询定时任务。
 *
 * @param context 应用运行时上下文。
 * @param options 定时任务注册选项。
 * @return {() => void} 停止定时检查的清理函数。
 */
export function registerCrons(
  context: AppContext,
  options: CronRegistrationOptions = {},
): () => void {
  const isDeploy = options.isDenoDeploy ?? isDenoDeploy;
  if (isDeploy()) {
    return () => {};
  }

  const registerInterval = options.setInterval ?? setInterval;
  const timer = registerInterval(() => {
    void context.scheduler.tick().catch((error) =>
      console.error("Poll schedule refresh failed", error)
    );
  }, pollSchedulerTickMs);
  return () => clearInterval(timer);
}

/**
 * 判断当前 Deno Deploy timeline 是否允许运行 Cron。
 *
 * @param timeline Deno Deploy timeline。
 * @return 允许运行时返回 true。
 */
export function shouldRunDeployCron(
  timeline: string | undefined,
): boolean {
  return timeline !== undefined && deployCronAllowedTimelines.has(timeline);
}

/**
 * 读取 Deno Deploy timeline。
 *
 * @return timeline 值，读取失败或未配置时返回 undefined。
 */
export function readDenoTimeline(): string | undefined {
  try {
    return Deno.env.get("DENO_TIMELINE") ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * 判断当前是否运行在 Deno Deploy。
 *
 * @return 运行在 Deno Deploy 时返回 true。
 */
function isDenoDeploy(): boolean {
  try {
    if (
      Deno.env.get("DENO_DEPLOYMENT_ID") ||
      Deno.env.get("DENO_DEPLOY") === "true"
    ) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * 根据最近调度开始时间判断是否应执行轮询。
 *
 * @param lastPollStartedAt 最近调度开始时间戳。
 * @param lastPollAt 最近轮询完成时间。
 * @param polling 轮询间隔设置。
 * @param now 当前时间。
 * @return 应执行轮询时返回 true。
 */
export function shouldPollFromLastStart(
  lastPollStartedAt: number | undefined,
  lastPollAt: string | undefined,
  polling: Pick<
    PollingSettings,
    "intervalStartedAt" | "intervalUnit" | "intervalValue"
  >,
  now: Date = new Date(),
): boolean {
  const latestPollBaseline = latestValidTimestamp(
    lastPollStartedAt,
    Date.parse(lastPollAt ?? ""),
    Date.parse(polling.intervalStartedAt ?? ""),
  );

  return latestPollBaseline === undefined ||
    now.getTime() - latestPollBaseline >= pollingIntervalMs(polling);
}

/**
 * 从候选时间戳中获取最新的合法值。
 *
 * @param values 候选毫秒时间戳。
 * @return 最新合法时间戳，不存在时返回 undefined。
 */
function latestValidTimestamp(
  ...values: Array<number | undefined>
): number | undefined {
  const timestamps = values.filter((value): value is number =>
    typeof value === "number" && Number.isFinite(value)
  );
  return timestamps.length > 0 ? Math.max(...timestamps) : undefined;
}

/**
 * 计算轮询间隔毫秒数。
 *
 * @param polling 轮询间隔设置。
 * @return 轮询间隔毫秒数。
 */
export function pollingIntervalMs(
  polling: Pick<PollingSettings, "intervalUnit" | "intervalValue">,
): number {
  const intervalValue = Math.max(1, polling.intervalValue);
  switch (polling.intervalUnit) {
    case "second":
      return Math.max(3, intervalValue) * 1000;
    case "hour":
      return intervalValue * 60 * 60 * 1000;
    case "day":
      return intervalValue * 24 * 60 * 60 * 1000;
    case "week":
      return intervalValue * 7 * 24 * 60 * 60 * 1000;
    case "month":
      return intervalValue * 30 * 24 * 60 * 60 * 1000;
    case "minute":
    default:
      return intervalValue * 60 * 1000;
  }
}
