/**
 * @file 本文件组装定时检查所需的轻量服务，在实际通知时加载通知模块。
 */
import { createDetailMonitor } from "./detail_alert.ts";
import { createPollScheduler } from "../crons.ts";
import { createAppStorage } from "../storage/factory.ts";
import { defaultAppSettingsFromEnv } from "./default_settings.ts";
import { createMatcher } from "./matcher.ts";
import { createPollingTopicSource } from "./heybox_polling_source.ts";
import { createPoller } from "./poller.ts";
import { createPollingNotifier } from "./polling_notifier.ts";
import { cachePollSchedule } from "../storage/poll_schedule_cache.ts";

/** 供网页请求与定时任务共享的轮询依赖。 */
export type PollingContext = ReturnType<typeof createPollingContext>;

/**
 * 创建轻量轮询上下文；按配置优先使用杭州，Oracle 与 Deno 回退，所有账号共享取数预算。
 *
 * @param {{cacheSchedule?: boolean, durableNotifications?: boolean}} options 常驻进程的快照缓存与持久投递。
 * @return {object} 默认设置、存储、数据源、匹配器、轮询器与调度器。
 */
export function createPollingContext(
  options: { cacheSchedule?: boolean; durableNotifications?: boolean } = {},
) {
  const defaultSettings = defaultAppSettingsFromEnv();
  const backend = createAppStorage(defaultSettings, {
    notificationOutbox: options.durableNotifications,
  });
  const storage = options.cacheSchedule ? cachePollSchedule(backend) : backend;
  const matcher = createMatcher();
  const pollingNotifier = createPollingNotifier(storage);
  const monitor = createDetailMonitor(storage, pollingNotifier);
  const source = createPollingTopicSource(Deno.env, { monitor });
  const poller = createPoller({
    matcher,
    source,
    storage,
    notifier: pollingNotifier,
  });
  const scheduler = createPollScheduler({ poller, storage, monitor });
  return {
    defaultSettings,
    storage,
    matcher,
    source,
    poller,
    scheduler,
    notificationDelivery: pollingNotifier.flush,
  };
}
