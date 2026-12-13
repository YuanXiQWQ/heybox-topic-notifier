/** @file 管理员面板：邀请码管理及经过再认证的超级管理员用户操作。 */
import {
  alertRules,
  controlVerification,
  type VerificationNodes,
  verificationNodes,
} from "./admin_verification.ts";
import { changeAlert, visibleIncident } from "./services/detail_alert.ts";
import type { TopicSource } from "./services/topic_source.ts";
import { bodyLimit } from "@hono/hono/body-limit";
import { Hono } from "@hono/hono";
import { hashPassword } from "./auth/password.ts";
import { readAuthSession } from "./auth/session.ts";
import {
  normalizeDisplayName,
  normalizeUsername,
  validAccountName,
} from "./auth/account_names.ts";
import { type TotpConfig, verifyEncryptedTotpCode } from "./auth/totp.ts";
import {
  accountRole,
  isAdministrator,
  newInvitationCode,
  normalizeInvitation,
  secretDigest,
} from "./auth/roles.ts";
import { settingsForDevice } from "./services/device_settings.ts";
import { getMessages, localeFromRequest } from "./locales/index.ts";
import type { UserAccount } from "./models.ts";
import { parseCookies } from "./security/cookies.ts";
import {
  csrfTokenForRequest,
  verifyCsrfToken,
  withCsrfCookie,
} from "./security/csrf.ts";
import { logSecurityAuditEvent } from "./security/audit_log.ts";
import type { Storage } from "./storage/types.ts";
import { type AdminUser, renderAdmin } from "./views/admin.ts";

/**
 * @param {Storage} storage 权威存储。
 * @param {TotpConfig} totp 验证器配置；缺失时禁止解锁。
 * @param {TopicSource} [source] 共享取数队列。
 * @param {VerificationNodes} [nodes] 固定验证出口。
 * @param {(id: string) => void} [recover] 验证成功后的全站补查入口。
 * @return {Hono} 管理路由，所有写操作再次在存储事务中校验身份。
 */
export function createAdminRoutes(
  storage: Storage,
  totp?: TotpConfig,
  source?: TopicSource,
  nodes?: VerificationNodes,
  recover?: (id: string) => void,
) {
  const app = new Hono<{ Variables: { account: UserAccount } }>();
  /**
   * @param {import("@hono/hono").Context} c 当前请求。
   * @return {Promise<string>} 绑定当前登录令牌的授权索引。
   */
  async function grantId(c: import("@hono/hono").Context): Promise<string> {
    return await secretDigest(
      "admin:" +
        (parseCookies(c.req.header("cookie")).get("heybox_session") ?? ""),
    );
  }
  /**
   * @param {import("@hono/hono").Context} c 当前请求。
   * @param {UserAccount} account 数据库账号。
   * @param {boolean} verification 是否仅授权验证管理。
   * @return {Promise<number | false>} 有效授权的绝对到期时间，无授权时返回 false。
   */
  async function unlocked(
    c: import("@hono/hono").Context,
    account: UserAccount,
    verification = false,
  ): Promise<number | false> {
    const nonce = parseCookies(c.req.header("cookie")).get(
      "heybox_admin_session",
    );
    if (!nonce || !/^[a-f0-9-]{36}$/.test(nonce)) return false;
    const id = await grantId(c),
      grant = await storage.administration?.getTemporary(id);
    if (
      !(totp?.secretEncryptionKey &&
        (verification
          ? isAdministrator(account)
          : accountRole(account) === "superadmin") &&
        grant?.binding === await secretDigest(nonce) &&
        grant.userId === account.id &&
        grant.roleVersion === (account.roleVersion ?? 0) &&
        grant.method === "totp" && grant.credentialDigest)
    ) return false;
    const credentials = await storage.listTotpCredentials(account.id);
    for (const credential of credentials) {
      if (
        credential.credentialId === grant.credentialId &&
        await secretDigest(credential.secretEncrypted) ===
          grant.credentialDigest
      ) {
        const expires = Date.parse(grant.expiresAt);
        return expires > Date.now() ? expires : false;
      }
    }
    return false;
  }
  /**
   * @param {import("@hono/hono").Context} c 当前请求。
   * @param {string[]} codes 刚生成的邀请码。
   * @param {string} error 操作错误。
   * @return {Promise<Response>} 管理页面。
   */
  async function page(
    c: import("@hono/hono").Context,
    codes: string[] = [],
    error = "",
  ): Promise<Response> {
    const account = c.get("account") as UserAccount,
      settings = settingsForDevice(
        await storage.forUser(account.id).getSettings(),
        c.req.raw,
      );
    const csrf = csrfTokenForRequest(c.req.header("cookie"), c.req.url);
    const verified = await unlocked(c, account, true);
    const ownerHasTotp =
      (await storage.listTotpCredentials(account.id)).length > 0;
    const target = c.req.query("verify") ?? "";
    const query = /^[a-f0-9-]{36}$/.test(target) ? "?verify=" + target : "";
    const gate = ownerHasTotp && !verified;
    if (c.req.method === "GET") {
      if (gate && !c.req.path.endsWith("/unlock")) {
        return c.redirect("/admin/unlock" + query, 303);
      }
      if (!gate && c.req.path.endsWith("/unlock")) {
        return c.redirect("/admin" + query, 303);
      }
    }
    const canManageUsers = verified && accountRole(account) === "superadmin";
    let users: AdminUser[] | undefined;
    if (canManageUsers) {
      users = await Promise.all(
        (await storage.listAccounts()).map(async (user) => ({
          id: user.id,
          username: user.username,
          displayName: user.displayName ?? "",
          role: accountRole(user),
          roleVersion: user.roleVersion ?? 0,
          createdAt: user.createdAt,
          primaryEmail: user.primaryEmail ?? "",
          emailVerified: user.emailVerified === true,
          hasPassword: Boolean(
            user.passwordHash || await storage.getPasswordCredential(user.id),
          ),
        })),
      );
    }
    const invitations = gate
      ? []
      : (await storage.administration!.listInvitations())
        .filter((item) =>
          accountRole(account) === "superadmin" || item.createdBy === account.id
        );
    return withCsrfCookie(
      c.html(
        renderAdmin({
          account,
          alert: verified
            ? await storage.administration!.readAlert()
            : undefined,
          verifyId: new URL(c.req.url).searchParams.get("verify") ?? "",
          adminExpiresAt: verified || undefined,
          ownerHasTotp,
          totpDigits: totp?.digits,
          settings,
          csrfToken: csrf.token,
          invitations,
          users,
          codes,
          error,
          saved: new URL(c.req.url).searchParams.get("saved") === "1",
        }),
      ),
      csrf,
    );
  }
  /**
   * @param {Error} error 内部失败。
   * @param {import("@hono/hono").Context} c 请求。
   * @return {Response} 不泄露数据库参数的错误反馈。
   */
  app.onError((_error, c) => {
    logSecurityAuditEvent({
      code: "admin_operation_failed",
      level: "warn",
      message: "管理操作未完成。",
      request: c.req.raw,
    });
    return c.text(getMessages(localeFromRequest(c.req.raw)).autoSaveError, 500);
  });
  app.use(
    "*",
    bodyLimit({
      maxSize: 16_384,
      onError: (c) =>
        c.text(
          getMessages(localeFromRequest(c.req.raw)).adminInputInvalid,
          413,
        ),
    }),
  );
  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store, private");
    // 同站表单必须保留 Origin，跨站仍不发送管理页面地址。
    c.header("referrer-policy", "same-origin");
    const session = await readAuthSession(c.req.header("cookie"), storage);
    const account = session
      ? await storage.getAccountById(session.userId)
      : undefined;
    if (!account || !isAdministrator(account) || !storage.administration) {
      logSecurityAuditEvent({
        code: "admin_access_denied",
        level: "warn",
        message: "管理权限校验未通过。",
        request: c.req.raw,
        userId: session?.userId,
      });
      return c.text(
        getMessages(localeFromRequest(c.req.raw)).adminAccessDenied,
        403,
      );
    }
    c.set("account", account);
    if (c.req.method !== "GET") {
      const origin = c.req.header("origin"),
        fetchSite = c.req.header("sec-fetch-site");
      if (
        (origin && origin !== new URL(c.req.url).origin) ||
        fetchSite === "cross-site"
      ) {
        return c.text(
          getMessages(localeFromRequest(c.req.raw)).adminAccessDenied,
          403,
        );
      }
      if (Number(c.req.header("content-length") ?? 0) > 16_384) {
        return c.text(
          getMessages(localeFromRequest(c.req.raw)).adminInputInvalid,
          413,
        );
      }
      const form = await c.req.parseBody();
      if (!verifyCsrfToken(c.req.header("cookie"), form.csrfToken)) {
        return c.text(
          getMessages(localeFromRequest(c.req.raw)).adminAccessDenied,
          403,
        );
      }
      const streaming = c.req.path === "/admin/verification/control" &&
        ["input", "frame", "stop"].includes(String(form.op));
      if (
        !(await storage.recordRateLimitHit(
          [streaming ? "admin-verification-stream" : "admin-write", account.id],
          streaming ? 2400 : 30,
          60_000,
        )).allowed
      ) {
        return c.text(
          getMessages(localeFromRequest(c.req.raw)).adminRateLimited,
          429,
        );
      }
    }
    await next();
    if (c.res.status === 403) {
      logSecurityAuditEvent({
        code: "admin_write_denied",
        level: "warn",
        message: "管理操作权限校验未通过。",
        userId: account.id,
        request: c.req.raw,
      });
    }
  });
  /**
   * @param {import("@hono/hono").Context} c 当前请求。
   * @return {Promise<Response>} 按身份和再验证状态展示面板。
   */
  app.get("/", (c) => page(c));
  /** 独立验证页保留通知中的站内故障标识。 */
  app.get("/unlock", (c) => page(c));
  /** 已绑定动态码的管理员须先解锁才能操作邀请码。 */
  app.use("/invitations/*", async (c, next) => {
    const account = c.get("account");
    if (
      (await storage.listTotpCredentials(account.id)).length &&
      !(await unlocked(c, account, true))
    ) {
      return c.body(null, 403);
    }
    await next();
  });
  /** 验证管理操作要求当前会话完成身份验证。 */
  app.use("/verification/*", async (c, next) => {
    if (!await unlocked(c, c.get("account"), true)) return c.body(null, 403);
    await next();
  });
  /** @return {Promise<Response>} 仅回传可见故障的公开摘要。 */
  app.get("/verification/status", async (c) => {
    const i = visibleIncident(await storage.administration!.readAlert());
    return c.json(
      i ? { id: i.id, since: i.since, count: i.count, nodes: i.nodes } : null,
    );
  });
  /** @return {Promise<Response>} 更新全站阈值，保留并发产生的故障。 */
  app.post("/verification/settings", async (c) => {
    const rules = alertRules(await c.req.parseBody());
    if (!rules) {
      return c.text(
        getMessages(localeFromRequest(c.req.raw)).adminInputInvalid,
        400,
      );
    }
    await changeAlert(storage.administration!, (s) => {
      s.rules = rules;
      return true;
    }, c.get("account").id);
    if (c.req.header("x-autosave") === "1") return c.body(null, 204);
    return c.redirect("/admin?saved=1", 303);
  });
  /** @return {Promise<Response>} 转发受限操作，原始回执不经网站。 */
  app.post(
    "/verification/control",
    async (c) =>
      await controlVerification(
        storage.administration!,
        nodes ?? verificationNodes(),
        await c.req.parseBody(),
        await grantId(c),
        source,
        recover,
      ),
  );
  /**
   * @param {import("@hono/hono").Context} c 当前请求。
   * @return {Promise<Response>} 当前会话的短期管理授权。
   */
  app.post("/unlock", async (c) => {
    const account = c.get("account"), form = await c.req.parseBody();
    if (!isAdministrator(account)) {
      return c.text(
        getMessages(localeFromRequest(c.req.raw)).adminAccessDenied,
        403,
      );
    }
    if (
      !(await storage.recordRateLimitHit(
        ["admin-unlock", account.id],
        5,
        600_000,
      )).allowed
    ) {
      return c.text(
        getMessages(localeFromRequest(c.req.raw)).adminRateLimited,
        429,
      );
    }
    if (!totp?.secretEncryptionKey) return page(c, [], "totp-config");
    const code = String(form.totpCode ?? "").trim();
    let verifiedCredential;
    if (new RegExp(`^[0-9]{${totp.digits}}$`).test(code)) {
      for (const credential of await storage.listTotpCredentials(account.id)) {
        if (
          await verifyEncryptedTotpCode(code, credential.secretEncrypted, totp)
        ) {
          verifiedCredential = credential;
          break;
        }
      }
    }
    // 原子占用验证码，覆盖其全部有效时间窗，防止跨会话并发重放。
    const accepted = verifiedCredential && (await storage.recordRateLimitHit(
      [
        "admin-totp-use",
        account.id,
        await secretDigest(
          `${totp.secretEncryptionKey}:${account.id}:${code}`,
        ),
      ],
      1,
      (2 * totp.verificationWindow + 2) * totp.periodSeconds * 1000,
    )).allowed;
    if (!accepted || !verifiedCredential) {
      logSecurityAuditEvent({
        code: "admin_reauth_failed",
        level: "warn",
        message: "管理员再认证失败。",
        userId: account.id,
        request: c.req.raw,
      });
      return page(c, [], "totp");
    }
    const id = await grantId(c), nonce = crypto.randomUUID();
    await storage.administration!.putTemporary({
      id,
      binding: await secretDigest(nonce),
      userId: account.id,
      roleVersion: account.roleVersion ?? 0,
      method: "totp",
      credentialId: verifiedCredential.credentialId,
      credentialDigest: await secretDigest(verifiedCredential.secretEncrypted),
      expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    logSecurityAuditEvent({
      code: "admin_reauth_succeeded",
      message: "管理员当前会话已通过再认证。",
      userId: account.id,
    });
    c.header(
      "set-cookie",
      "heybox_admin_session=" + nonce +
        "; Path=/admin; HttpOnly; SameSite=Strict" +
        (new URL(c.req.url).protocol === "https:" ? "; Secure" : ""),
      { append: true },
    );
    const target = c.req.query("verify") ?? "";
    return c.redirect(
      /^[a-f0-9-]{36}$/.test(target) ? "/admin?verify=" + target : "/admin",
      303,
    );
  });
  /**
   * @param {import("@hono/hono").Context} c 当前请求。
   * @return {Promise<Response>} 仅展示一次的邀请码原文。
   */
  app.post("/invitations", async (c) => {
    const form = await c.req.parseBody(),
      account = c.get("account"),
      count = Number(form.count),
      note = String(form.note ?? "").trim(),
      expires = String(form.expiresAt ?? "");
    if (
      !Number.isInteger(count) || count < 1 || count > 20 ||
      note.length > 120 ||
      (expires &&
        (!Number.isFinite(Date.parse(expires)) ||
          Date.parse(expires) <= Date.now()))
    ) return page(c, [], "invalid");
    const codes = Array.from({ length: count }, newInvitationCode);
    const invitations = await Promise.all(codes.map(async (code) => ({
      id: await secretDigest(normalizeInvitation(code)),
      createdAt: new Date().toISOString(),
      createdBy: account.id,
      note,
      ...(expires ? { expiresAt: new Date(expires).toISOString() } : {}),
    })));
    const result = await storage.administration!.issue(account.id, invitations);
    logSecurityAuditEvent({
      code: "admin_invitation_issue",
      message: "管理员生成邀请码。",
      userId: account.id,
      details: { count, result },
    });
    return result === "ok" ? page(c, codes) : page(c, [], result);
  });
  /**
   * @param {import("@hono/hono").Context} c 当前请求。
   * @return {Promise<Response>} 权限校验后的撤销结果。
   */
  app.post("/invitations/:id/revoke", async (c) => {
    const account = c.get("account"), id = c.req.param("id");
    const value = (await storage.administration!.listInvitations()).find(
      (item) => item.id === id,
    );
    if (
      !value ||
      (value.createdBy !== account.id && accountRole(account) !== "superadmin")
    ) {
      return c.text(
        getMessages(localeFromRequest(c.req.raw)).adminAccessDenied,
        403,
      );
    }
    const result = await storage.administration!.revoke(account.id, id);
    logSecurityAuditEvent({
      code: "admin_invitation_revoke",
      message: "管理员撤销邀请码。",
      userId: account.id,
      details: { result },
    });
    return result === "ok"
      ? c.redirect("/admin?saved=1", 303)
      : page(c, [], result);
  });
  /**
   * @param {import("@hono/hono").Context} c 当前请求。
   * @return {Promise<Response>} 超级管理员的字段白名单操作结果。
   */
  app.post("/users/:action", async (c) => {
    const actor = c.get("account");
    if (!(await unlocked(c, actor))) {
      return c.text(
        getMessages(localeFromRequest(c.req.raw)).adminAccessDenied,
        403,
      );
    }
    const form = await c.req.parseBody(), action = c.req.param("action");
    let id = String(form.id ?? ""), assignedRole: string | undefined;
    const version = Number(form.roleVersion);
    if (
      (action === "edit" || action === "delete") &&
      (!Number.isSafeInteger(version) || version < 0)
    ) return page(c, [], "invalid");
    let result: string;
    if (action === "delete") {
      const target = await storage.getAccountById(id);
      if (!target || String(form.confirmUsername ?? "") !== target.username) {
        return page(c, [], "invalid");
      }
      result = await storage.administration!.deleteUser(
        actor.id,
        id,
        version,
      );
    } else if (action === "create" || action === "edit") {
      const username = normalizeUsername(String(form.username ?? "")),
        displayName = normalizeDisplayName(String(form.displayName ?? "")),
        role = String(form.role ?? "user");
      if (
        !validAccountName(username) ||
        (displayName && !validAccountName(displayName)) ||
        !["user", "admin", "superadmin"].includes(role)
      ) return page(c, [], "invalid");
      const typedRole = role as NonNullable<UserAccount["role"]>;
      assignedRole = role;
      if (action === "edit") {
        result = await storage.administration!.editUser(actor.id, {
          id,
          username,
          displayName,
          role: typedRole,
          roleVersion: version,
        });
      } else {
        const password = String(form.password ?? "");
        if (
          password.length < 12 || password.length > 1024 ||
          password !== form.confirmPassword
        ) return page(c, [], "invalid");
        const now = new Date().toISOString(), userId = crypto.randomUUID();
        id = userId;
        result = await storage.administration!.createUser(actor.id, {
          account: {
            id: userId,
            username,
            displayName,
            role: typedRole,
            createdAt: now,
            authVersion: 2,
          },
          password: { ...await hashPassword(password), userId, updatedAt: now },
        });
      }
    } else return c.notFound();
    logSecurityAuditEvent({
      code: "admin_user_" + action,
      message: "超级管理员执行账号管理操作。",
      userId: actor.id,
      details: { targetId: id, role: assignedRole, result },
    });
    return result === "ok"
      ? c.redirect("/admin?saved=1", 303)
      : page(c, [], result);
  });
  return app;
}
