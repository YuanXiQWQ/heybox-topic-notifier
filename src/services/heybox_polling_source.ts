/** @file 组装杭州优先、Oracle 本机及 Deno 备用取数，不改变网站、存储和通知所在节点。 */
import type { StorageEnvironment } from "../storage/factory.ts";
import { createHeyboxTopicSource } from "./heybox_topic_source.ts";
import { requireHeyboxDeviceId } from "./heybox_device_identity.ts";
import { withDetailRelay } from "./heybox_detail_relay.ts";
import { createRemoteTopicSource } from "./heybox_source_relay.ts";
import { withSourceFailover } from "./heybox_source_failover.ts";
import type { NamedTopicSource } from "./heybox_detail_failover.ts";
import type { TopicSource } from "./topic_source.ts";

/**
 * 校验成对配置并按固定优先级创建取数链；未配置杭州时保留 Oracle 主用。
 * @param {StorageEnvironment} environment 服务私有环境配置。
 * @param {{fetchFn?: typeof fetch; now?: () => number}} dependencies 可替换的传输、时钟与全站提醒。
 * @return {TopicSource} 所有账号共用的列表与详情来源。
 */
export function createPollingTopicSource(
  environment: StorageEnvironment = Deno.env,
  dependencies: {
    fetchFn?: typeof fetch;
    now?: () => number;
    monitor?: ReturnType<
      typeof import("./detail_alert.ts").createDetailMonitor
    >;
  } = {},
): TopicSource {
  const signatureMode = environment.get("HEYBOX_SIGNATURE_MODE");
  const deviceId = environment.get("HEYBOX_DEVICE_ID");
  const direct = createHeyboxTopicSource({
    cookie: environment.get("HEYBOX_COOKIE"),
    deviceId: deviceId?.trim() ? requireHeyboxDeviceId(deviceId) : undefined,
    signatureMode: signatureMode === "app" || signatureMode === "web" ||
        signatureMode === "app-v1149" || signatureMode === "app-v1149-rnd14"
      ? signatureMode
      : undefined,
    userAgent: environment.get("HEYBOX_USER_AGENT"),
    fetchFn: dependencies.fetchFn,
    now: dependencies.now ? () => new Date(dependencies.now!()) : undefined,
  });
  /**
   * 只接受完整的地址与密钥组合，错误不回显配置内容。
   * @param {string} prefix 配置项公共前缀。
   * @return {{url: string; token: string} | undefined} 完整配置或未启用。
   */
  function pair(prefix: string): { url: string; token: string } | undefined {
    const url = environment.get(`${prefix}_URL`)?.trim();
    const token = environment.get(`${prefix}_TOKEN`)?.trim();
    if (Boolean(url) !== Boolean(token)) {
      throw new Error(`Configure both ${prefix}_URL and ${prefix}_TOKEN`);
    }
    return url && token ? { url, token } : undefined;
  }
  const primary = pair("HEYBOX_PRIMARY_SOURCE");
  const guest = pair("HEYBOX_GUEST_DETAIL");
  const relay = pair("HEYBOX_DETAIL_RELAY");
  const routes: NamedTopicSource[] = [];
  if (primary) {
    routes.push({
      name: environment.get("HEYBOX_PRIMARY_SOURCE_NAME")?.trim() || "aliyun",
      source: createRemoteTopicSource({
        ...primary,
        ...dependencies,
        local: true,
      }),
    });
  }
  routes.push({
    name: "oracle",
    source: guest
      ? withDetailRelay(direct, { ...guest, ...dependencies, local: true })
      : direct,
  });
  if (relay) {
    routes.push({
      name: "deno",
      source: createRemoteTopicSource({ ...relay, ...dependencies }),
    });
  }
  return withSourceFailover(routes, {
    monitor: dependencies.monitor,
    now: dependencies.now,
    requestsPerMinute: Number(
      environment.get("HEYBOX_DETAIL_REQUESTS_PER_MINUTE") ?? "3",
    ),
  });
}
