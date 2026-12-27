/** @file 管理员验证的节点选择、站内状态和有限的人工操作。 */
import { secretDigest } from "./auth/roles.ts";
import {
  type AlertRules,
  changeAlert,
  visibleIncident,
} from "./services/detail_alert.ts";
import {
  privateVerification,
  requireControl,
  type VerificationHandler,
} from "./services/detail_verification.ts";
import type { AdministrationStore } from "./storage/administration_types.ts";
import type { TopicSource } from "./services/topic_source.ts";

/** 只从部署环境读取节点，客户端无法指定主机或令牌。 */
export type VerificationNodes = Map<string, VerificationHandler>;
/** @return {VerificationNodes} 与详情取数一致的回环地址，Deno 不提供隔离验证。 */
export function verificationNodes(): VerificationNodes {
  const nodes: VerificationNodes = new Map();
  for (
    const [name, prefix] of [["oracle", "HEYBOX_GUEST_DETAIL"], [
      Deno.env.get("HEYBOX_PRIMARY_SOURCE_NAME")?.trim() || "aliyun",
      "HEYBOX_PRIMARY_SOURCE",
    ]]
  ) {
    const url = Deno.env.get(prefix + "_URL")?.trim(),
      token = Deno.env.get(prefix + "_TOKEN")?.trim();
    if (url && token) {
      nodes.set(name, privateVerification({ url, token, local: true }));
    }
  }
  return nodes;
}
/**
 * @param {Record<string,unknown>} form 阈值表单。
 * @return {AlertRules | undefined} 有效配置，未启用的项记为零。
 */
export function alertRules(
  form: Record<string, unknown>,
): AlertRules | undefined {
  const minutes = form.time === "on" ? Number(form.minutes) : 0,
    rounds = form.count === "on" ? Number(form.rounds) : 0;
  if (
    !["all", "any"].includes(String(form.mode)) || !Number.isInteger(minutes) ||
    !Number.isInteger(rounds) ||
    minutes < (form.time === "on" ? 1 : 0) || minutes > 10080 ||
    rounds < (form.count === "on" ? 1 : 0) || rounds > 10000
  ) return;
  return {
    minutes,
    rounds,
    notify: form.notify === "on",
    all: form.mode === "all",
  };
}

/**
 * @param {AdministrationStore} store 全站状态。
 * @param {VerificationNodes} nodes 可用私有节点。
 * @param {Record<string,unknown>} form 管理员请求。
 * @param {string} grant 当前管理员会话摘要。
 * @param {TopicSource} [source] 取数队列，确认成功后清除对应退避。
 * @param {(id: string) => void} [recover] 仅由成功结束当前故障的请求安排补查。
 * @return {Promise<Response>} 仅状态、节点名或隔离浏览器截图。
 */
export async function controlVerification(
  store: AdministrationStore,
  nodes: VerificationNodes,
  form: Record<string, unknown>,
  grant: string,
  source?: TopicSource,
  recover?: (id: string) => void,
): Promise<Response> {
  const state = await store.readAlert();
  const i = visibleIncident(state);
  const op = String(form.op);
  if (op !== "stop" && (!i || form.id !== i.id)) {
    return new Response(null, { status: 410 });
  }
  if (typeof form.tab !== "string" || !/^[a-f0-9-]{36}$/.test(form.tab)) {
    return new Response(null, { status: 400 });
  }
  let command;
  try {
    const session = await secretDigest([grant, form.tab, form.id].join(":"));
    command = requireControl({
      session,
      op,
      input: op === "input" ? JSON.parse(String(form.input)) : undefined,
    });
  } catch {
    return new Response(null, { status: 400 });
  }
  let busy = false;
  // 页面在启动应答前离开时尚无节点名，只允许各节点释放与该授权、标签页和事件完全匹配的会话。
  const cancelStart = op === "stop" && form.node === "";
  for (const [name, forward] of nodes) {
    if (op !== "stop" && !i?.nodes.includes(name)) continue;
    if (op !== "start" && !cancelStart && name !== form.node) continue;
    try {
      const response = await forward(command);
      if (!response.ok) {
        if (op === "start") {
          console.warn(
            JSON.stringify({
              event: "verification_start_failed",
              status: response.status,
            }),
          );
        }
        busy ||= response.status === 409;
        continue;
      }
      if (op === "start") {
        await response.body?.cancel();
        return Response.json({ node: name });
      }
      if (
        op === "frame" && response.headers.get("content-type") === "image/png"
      ) return response;
      const result = await response.json();
      if (op === "frame" && result.accepted === true) {
        let resolved = false;
        await changeAlert(store, (s) => {
          // 版本冲突会重试，只有最终提交者可以解除退避并安排补查。
          resolved = s.incident?.id === i?.id && !!i;
          if (!resolved) return false;
          delete s.incident;
          return true;
        });
        if (!resolved || !i) return new Response(null, { status: 410 });
        source?.verificationAccepted?.(name, i.id);
        recover?.(i.id);
        return Response.json({ accepted: true });
      }
      return Response.json({ ready: result.ready === true });
    } catch {
      if (op === "start") {
        console.warn(
          JSON.stringify({ event: "verification_start_unreachable" }),
        );
      }
    }
  }
  return new Response(null, { status: busy ? 409 : 503 });
}
