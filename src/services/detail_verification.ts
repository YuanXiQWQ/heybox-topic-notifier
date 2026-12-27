/** @file 在固定私有出口转发有限的人工操作。回执仅在同机浏览器和持有身份锁的 SDK 间传递。 */
import {
  type DetailRelayConfig,
  readLimited,
  requireDetailRelayEndpoint,
} from "./heybox_detail_relay.ts";
import type { SdkCaptchaStore } from "./heybox_sdk_captcha.ts";
import type { TopicPost } from "../models.ts";

/** 外层只允许管理员指针或有限键盘输入，禁止任意导航和脚本。 */
export type Control = {
  op: "start" | "frame" | "stop" | "input";
  session: string;
  input?: { kind: string; x?: number; y?: number; key?: string };
};
/** 回环接口，成功只能返回状态或单帧图像。 */
export type VerificationHandler = (command: Control) => Promise<Response>;

/**
 * @param {unknown} value 不可信输入。
 * @return {Control} 去掉所有未允许字段的操作。
 */
export function requireControl(value: unknown): Control {
  const c = value as Control;
  if (
    !c || typeof c.session !== "string" || !(/^[a-f0-9]{64}$/).test(c.session)
  ) throw new Error("Invalid session");
  const { op, session } = c;
  if (op === "frame" || op === "stop" || op === "start") return { op, session };
  const i = c.input;
  if (op === "input" && i && typeof i.kind === "string") {
    if (
      i.kind === "key" && typeof i.key === "string" &&
      ((i.key.length === 1 && i.key.charCodeAt(0) >= 32) ||
        ["Backspace", "Enter", "Tab", "ArrowLeft", "ArrowRight", "Escape"]
          .includes(i.key))
    ) return { op, session, input: { kind: "key", key: i.key } };
    if (
      ["down", "move", "up"].includes(i.kind) && Number.isFinite(i.x) &&
      Number.isFinite(i.y) && i.x! >= 0 && i.x! < 960 && i.y! >= 0 && i.y! < 720
    ) return { op, session, input: { kind: i.kind, x: i.x, y: i.y } };
  }
  throw new Error("Invalid operation");
}

/**
 * @param {DetailRelayConfig} config 固定回环服务配置。
 * @param {Control} command 已鉴权的受限操作。
 * @param {string} [appId] 仅 SDK 到同机浏览器启动时附加上游给出的应用号。
 * @return {Promise<Response>} 禁止重定向的有时限请求。
 */
export function privateRequest(
  config: DetailRelayConfig,
  command: Control,
  appId?: string,
) {
  const url = requireDetailRelayEndpoint(config);
  if (!config.local) throw new Error("Local verification only");
  url.pathname = "/v1/verification";
  return (config.fetchFn ?? fetch)(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(command.op === "start" ? 40000 : 20000),
    headers: {
      authorization: "Bearer " + config.token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ...requireControl(command), appId }),
  });
}

/**
 * @param {DetailRelayConfig} config 本机或 SSH 回环服务。
 * @return {VerificationHandler} 不把私有响应内容透传到管理页面。
 */
export function privateVerification(
  config: DetailRelayConfig,
): VerificationHandler {
  return async (command) => {
    const response = await privateRequest(config, command);
    if (!response.ok) {
      await response.body?.cancel();
      return new Response(null, {
        status: response.status === 409 ? 409 : 503,
      });
    }
    if (
      command.op === "frame" &&
      response.headers.get("content-type") === "image/png"
    ) {
      return new Response(response.body, {
        headers: { "content-type": "image/png", "cache-control": "no-store" },
      });
    }
    const data = JSON.parse(await readLimited(response.body, 512));
    return Response.json({
      accepted: data.accepted === true,
      ready: data.ready === true,
    });
  };
}

/**
 * @param {SdkCaptchaStore} store SDK 当前挑战。
 * @param {(value:unknown)=>Promise<TopicPost>} confirm 原身份串行确认。
 * @param {DetailRelayConfig} browser 本机独立浏览器服务。
 * @param {object} [lifecycle] 将短时占用状态提供给同节点的普通轮询。
 * @return {VerificationHandler} 同一时间仅允许一个管理员使用当前挑战。
 */
export function sdkVerification(
  store: SdkCaptchaStore,
  confirm: (value: unknown) => Promise<TopicPost>,
  browser: DetailRelayConfig,
  lifecycle?: { verifying?: () => boolean },
): VerificationHandler {
  let current:
    | {
      session: string;
      id: string;
      expires: number;
      idle: number;
      busy: boolean;
    }
    | undefined;
  if (lifecycle) {
    lifecycle.verifying = () =>
      !!current && Date.now() < Math.min(current.expires, current.idle) &&
      store.read()?.id === current.id;
  }
  return async (command) => {
    let challenge = store.read();
    if (
      current &&
      (Date.now() >= Math.min(current.expires, current.idle) ||
        challenge?.id !== current.id)
    ) {
      const previous = current;
      current = undefined;
      await privateRequest(browser, { op: "stop", session: previous.session })
        .then((r) => r.body?.cancel()).catch(() => {});
      challenge = store.read();
    }
    if (
      !challenge || challenge.attemptedAt ||
      current && current.session !== command.session
    ) return new Response(null, { status: 409 });
    if (command.op === "start" && !current) {
      current = {
        session: command.session,
        id: challenge.id,
        expires: Date.now() + 300000,
        idle: Date.now() + 45000,
        busy: false,
      };
    }
    const owner = current;
    if (!owner || (owner.busy && command.op === "frame")) {
      return new Response(null, { status: 409 });
    }
    owner.idle = Date.now() + 45000;
    if (command.op === "frame") owner.busy = true;
    // 浏览器关闭可能耗时，迟到的启动或截图响应不能覆盖随后建立的会话。
    if (command.op === "stop") current = undefined;
    try {
      const response = await privateRequest(
        browser,
        command,
        command.op === "start" ? challenge.appId : undefined,
      );
      if (command.op !== "stop" && current !== owner) {
        await response.body?.cancel();
        return new Response(null, { status: 409 });
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (current === owner) current = undefined;
        return new Response(null, {
          status: response.status === 409 ? 409 : 503,
        });
      }
      if (
        response.headers.get("content-type") === "image/png" &&
        command.op === "frame"
      ) return response;
      const data = JSON.parse(await readLimited(response.body, 8192));
      if (command.op === "frame" && data.proof) {
        if (current !== owner) return new Response(null, { status: 409 });
        current = undefined;
        const result = await confirm({
          challengeId: owner.id,
          ticket: data.proof.ticket,
          randstr: data.proof.randstr,
          receivedAt: data.proof.receivedAt,
        });
        return Response.json({
          accepted: result.detailsComplete === true ||
            result.detailUnavailable === "deleted",
        });
      }
      return Response.json({ ready: true });
    } catch {
      if (current === owner) current = undefined;
      if (command.op === "start") {
        // 超时只代表本次请求结束，隔离浏览器仍可能正在启动。
        await privateRequest(browser, { op: "stop", session: owner.session })
          .then((r) => r.body?.cancel()).catch(() => {});
      }
      return new Response(null, { status: 503 });
    } finally {
      owner.busy = false;
    }
  };
}
