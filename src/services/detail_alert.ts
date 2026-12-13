/** @file 聚合全站详情验证故障，使用版本条件写入避免管理操作和轮询互相覆盖。 */
import type { Storage } from "../storage/types.ts";
import type { AdministrationStore } from "../storage/administration_types.ts";
import { isAdministrator } from "../auth/roles.ts";
import { getMessages } from "../locales/index.ts";
import type { createPollingNotifier } from "./polling_notifier.ts";

/** 两个阈值为零时关闭提醒，通知开关独立于面板。 */
export type AlertRules = {
  minutes: number;
  rounds: number;
  all: boolean;
  notify: boolean;
};
/** 只保存故障摘要，挑战和回执不进入业务数据库。 */
export type DetailIncident = {
  id: string;
  since: number;
  count: number;
  nodes: string[];
  sent: string[];
  delivery?: { user: string; until: number; lease: string };
  round: string;
};
/** 单例持久化状态，版本仅用于并发写入。 */
export type DetailAlert = {
  version: number;
  rules: AlertRules;
  incident?: DetailIncident;
};

/** @return {DetailAlert} 未配置的站点沿用十五分钟。 */
export function defaultAlert(): DetailAlert {
  return {
    version: 0,
    rules: { minutes: 15, rounds: 0, all: false, notify: true },
  };
}

/**
 * @param {DetailAlert} state 当前站点状态。
 * @param {number} now 当前毫秒时间。
 * @return {DetailIncident | undefined} 达到全站阈值的唯一事件。
 */
export function visibleIncident(state: DetailAlert, now = Date.now()) {
  const { rules: r, incident: i } = state;
  if (!i) return;
  const checks: boolean[] = [];
  if (r.minutes) checks.push(now - i.since >= r.minutes * 60000);
  if (r.rounds) checks.push(i.count >= r.rounds);
  if (checks.length && (r.all ? checks.every(Boolean) : checks.some(Boolean))) {
    return i;
  }
}

/**
 * 补取或打开提醒时复核账号和当前故障，防止离线期间已恢复的提醒再次出现。
 *
 * @param {Storage} storage 账号与全站故障存储。
 * @param {string} userId 已登录账号。
 * @return {Promise<string | undefined>} 当前允许投递的唯一验证路径。
 */
export async function verificationNotificationPath(
  storage: Storage,
  userId: string,
): Promise<string | undefined> {
  if (
    !storage.administration ||
    !isAdministrator(await storage.getAccountById(userId))
  ) return;
  const state = await storage.administration.readAlert();
  const incident = visibleIncident(state);
  if (state.rules.notify && incident) return "/admin?verify=" + incident.id;
}

/**
 * @param {AdministrationStore} store 管理存储。
 * @param {(state:DetailAlert)=>boolean} change 基于最新版本应用修改，返回假则取消。
 * @param {string} [actor] 面板写入时再次校验管理员。
 * @return {Promise<DetailAlert>} 提交后的最新状态。
 */
export async function changeAlert(
  store: AdministrationStore,
  change: (state: DetailAlert) => boolean,
  actor?: string,
) {
  for (let n = 0; n < 6; n++) {
    const state = await store.readAlert();
    if (!change(state)) return state;
    state.version++;
    if (await store.writeAlert(state, actor)) return state;
  }
  throw new Error("Alert update conflict");
}

/**
 * @param {Storage} storage 全站权威库。
 * @param {Pick<ReturnType<typeof createPollingNotifier>,"sendService">} notifier 系统通知通道。
 * @param {()=>number} now 测试时钟。
 * @return {object} 共享调度轮次、实际取数结果和延迟通知入口。
 */
export function createDetailMonitor(
  storage: Storage,
  notifier: Pick<ReturnType<typeof createPollingNotifier>, "sendService">,
  now = Date.now,
) {
  const store = storage.administration;
  let round = "", active: string | null | undefined, next = 0;
  return {
    /** 为同一调度内的所有账号划定同一轮次。 */
    begin() {
      round = crypto.randomUUID();
    },
    /** @return {boolean} 当前故障由全站提醒处理。 */
    pending: () => !!active,
    /** @return {string | undefined} 当前共享取数故障，供待处理详情关联重试原因。 */
    incident: () => active || undefined,
    /** @param {string} id 已经由管理员关闭的故障，不能清除并发产生的新故障。 */
    resolved(id: string) {
      if (active === id) active = null;
      next = 0;
    },
    /**
     * @param {string[] | null} nodes 实际触发验证的节点，空值表示完整详情成功。
     * @return {Promise<void>} 不为跳过与缓存命中计数。
     */
    async observe(nodes: string[] | null) {
      if (!store || (!nodes && active === null)) return;
      const key = round || crypto.randomUUID();
      try {
        const state = await changeAlert(store, (s) => {
          if (!nodes) {
            if (!s.incident) return false;
            delete s.incident;
            return true;
          }
          const i = s.incident ??= {
            id: crypto.randomUUID(),
            since: now(),
            count: 0,
            nodes: [],
            sent: [],
            round: "",
          };
          if (i.round !== key) {
            i.count++;
            i.round = key;
          }
          i.nodes = [...new Set([...i.nodes, ...nodes])];
          return true;
        });
        active = state.incident?.id ?? null;
        next = 0;
      } catch {
        console.warn("详情验证状态暂时无法写入");
      }
    },
    /** @return {Promise<void>} 冷却期间检查时间门槛，各管理员独立投递和重试。 */
    async flush() {
      round = "";
      if (!store || now() < next) return;
      next = now() + 15000;
      try {
        const state = await store.readAlert();
        active = state.incident?.id ?? null;
        const incident = visibleIncident(state, now());
        if (!incident || !state.rules.notify) return;
        for (const user of await storage.listAccounts()) {
          if (!isAdministrator(user) || incident.sent.includes(user.id)) {
            continue;
          }
          const lease = crypto.randomUUID();
          const current = await changeAlert(store, (s) => {
            const i = visibleIncident(s, now());
            if (
              !i || i.id !== incident.id || !s.rules.notify ||
              i.sent.includes(user.id) ||
              (i.delivery && i.delivery.until > now())
            ) return false;
            i.delivery = { user: user.id, until: now() + 120000, lease };
            return true;
          });
          if (current.incident?.delivery?.lease !== lease) {
            if (current.incident?.sent.includes(user.id)) continue;
            return;
          }
          let sent = false;
          try {
            const settings = await storage.forUser(user.id).getSettings();
            const m = getMessages(settings.locale);
            if (!isAdministrator(await storage.getAccountById(user.id))) continue;
            const latest = await store.readAlert();
            if (
              !latest.rules.notify ||
              visibleIncident(latest, now())?.delivery?.lease !== lease
            ) return;
            sent = (await notifier.sendService(
              {
                id: "verification:" + incident.id,
                title: m.notificationSourceFailureTitle,
                body: m.verificationBody,
                path: "/admin?verify=" + incident.id,
              },
              { ...settings, notificationProvider: "disabled" },
              user.id,
            )).sent;
          } catch {
            console.warn("单个管理员验证提醒稍后重试");
          } finally {
            await changeAlert(store, (s) => {
              if (s.incident?.delivery?.lease !== lease) return false;
              delete s.incident.delivery;
              if (sent) s.incident.sent.push(user.id);
              return true;
            });
          }
        }
      } catch {
        console.warn("详情验证提醒稍后重试");
      }
    },
  };
}
