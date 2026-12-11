/** @file 在服务器回环地址提供私有列表与 SDK 详情入口，不启动网站、数据库或业务轮询。 */
import { privateVerification } from "./services/detail_verification.ts";
import { createHeyboxTopicSource } from "./services/heybox_topic_source.ts";
import { requireHeyboxDeviceId } from "./services/heybox_device_identity.ts";
import {
  createDetailRelayHandler,
  withDetailRelay,
} from "./services/heybox_detail_relay.ts";
import { isAbsolute, join } from "node:path";
import { openNativeRetryFile } from "./services/heybox_native_retry_file.ts";
import { withPersistentListRetry } from "./services/heybox_list_retry.ts";

/**
 * 启动私有入口并在所有退出路径释放列表检查点的独占锁。
 * @return {Promise<void>} 服务已关闭或启动失败。
 */
async function main(): Promise<void> {
  /** 跨服务器调用的专用密钥，与本机 SDK 密钥分别配置。 */
  const token = Deno.env.get("HEYBOX_SOURCE_RELAY_TOKEN") ?? "";
  /** 固定列表身份在重启、故障和升级时保持不变。 */
  const deviceId = requireHeyboxDeviceId(Deno.env.get("HEYBOX_DEVICE_ID"));
  const direct = createHeyboxTopicSource({ deviceId });
  const stateDirectory = Deno.env.get("HEYBOX_SOURCE_STATE_DIR") ?? "";
  if (!isAbsolute(stateDirectory)) {
    throw new Error("Configure an absolute source state directory");
  }
  const binding = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceId)),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("").slice(0, 16);
  const checkpoint = await openNativeRetryFile(
    join(stateDirectory, "list-retry.json"),
    binding,
  );
  try {
    /** 详情只交给本机已有 SDK 服务，复用其持久身份、挑战和冷却。 */
    const source = withDetailRelay(
      withPersistentListRetry(direct, checkpoint),
      {
        url: "http://127.0.0.1:8788/v1/details",
        token: Deno.env.get("HEYBOX_GUEST_DETAIL_TOKEN") ?? "",
        local: true,
      },
    );
    /** 只接受本机或受限 SSH 转发的请求，不直接暴露公网接口。 */
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 8790 },
      createDetailRelayHandler({
        token,
        source,
        lists: true,
        verification: async (command) => {
          const forward = privateVerification({
            url: "http://127.0.0.1:8788",
            token: Deno.env.get("HEYBOX_GUEST_DETAIL_TOKEN") ?? "",
            local: true,
          });
          const response = await forward(command);
          if (
            response.ok &&
            response.headers.get("content-type")?.includes(
              "application/json",
            ) && (await response.clone().json()).accepted
          ) source.verificationAccepted?.();
          return response;
        },
      }),
    );

    /** 等待在途请求完成后退出，不重置 SDK 持久状态。 */
    const shutdown = (): void => {
      void server.shutdown();
    };
    Deno.addSignalListener("SIGTERM", shutdown);
    Deno.addSignalListener("SIGINT", shutdown);
    await server.finished;
    Deno.removeSignalListener("SIGTERM", shutdown);
    Deno.removeSignalListener("SIGINT", shutdown);
  } finally {
    checkpoint.close();
  }
}

try {
  await main();
} catch {
  console.error(
    JSON.stringify({
      event: "source_relay_stopped",
      reason: "configuration_state_or_runtime_unavailable",
    }),
  );
  Deno.exitCode = 1;
}
