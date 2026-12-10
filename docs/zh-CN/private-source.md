# 私有主取数节点与故障回退

网站、登录、业务调度、Turso 和通知继续由 Oracle 主站负责。可选主节点只提供小黑盒列表和详情；主站通过受限 SSH 转发访问它，不向用户开放其 HTTP 接口。主节点可部署在阿里云或其它满足运行要求的 Linux x86_64 服务器上。

## 取数与恢复

列表和详情分别按主节点 → Oracle → Deno 的顺序取数。Oracle 的详情使用已有本机 SDK，列表使用原固定身份；Deno 为最后一级备用。未配置主节点时直接使用 Oracle → Deno。

- 健康主节点不会消耗备用出口的上游请求。正常空列表是成功响应，不触发回退。
- 列表与详情分别冷却。所有账号、全部详情出口共享 `HEYBOX_DETAIL_REQUESTS_PER_MINUTE`，默认每滚动分钟 3 次。失败后的备用请求也计入额度，缓存命中不计数。预算耗尽保留任务等待下一窗口。
- 网络故障按 1、2、4、8、15 分钟退避，并遵守上游要求的更长冷却。到期后的下一条真实请求探测主节点，成功后恢复优先使用，没有空转探测任务。
- 列表请求限时 15 秒；经过本机隧道的 SDK 详情请求最多等待 60 秒，以容纳 SDK 首次注册。主节点停机、断网或转发失效不会阻止网站进程启动。
- 全部出口失败时保留错误和待处理内容，不把缺失正文视为完整内容，不把验证码或网络故障当作帖子删除。

Deno 需部署支持 `/v1/lists` 的 `src/detail_relay.ts` 才能承担列表备用。旧版只支持 `/v1/details` 时，详情仍可使用，列表会明确失败；健康检查不代表列表备用就绪。

## 主节点

先按[独立 SDK 说明](native-sdk.md)部署本机 `heybox-sdk-details.service`，保留 `/var/lib/heybox-sdk-details/` 的完整身份、挑战和冷却，不重复初始化。

将已验证提交安装到 `/opt/heybox-source-relay/releases/<commit>`，`current` 指向该目录。创建系统账号 `heybox-source`，为其创建权限 `0700` 的 `/var/lib/heybox-source-relay` 和 `/var/cache/heybox-source-relay`。源码由 root 持有，运行账号只读。

创建 root 持有、权限 `0600` 的 `/etc/heybox-topic-notifier/source-relay.env`：

```dotenv
HEYBOX_SOURCE_RELAY_TOKEN=<至少32字符的专用随机密钥>
HEYBOX_DEVICE_ID=<持续保留的固定列表身份>
```

列表身份允许 8–128 位字母、数字、下划线或连字符。已有身份直接沿用，不能随重启、故障或云厂商变更身份。跨服务器令牌与 SDK 本机令牌分开；不需要复制数据库、登录、邮件或通知凭据。

以运行账号预缓存 `src/source_relay.ts`，安装并启动 [`heybox-source-relay.service`](../../ops/heybox-source-relay.service)。unit 同时读取原有 `native-details.env` 中的本机 SDK 令牌。验证 `127.0.0.1:8790/healthz`；无鉴权列表与详情请求应返回 `401`，监听地址必须为 `127.0.0.1:8790`，不开放此端口的公网安全组规则。

`/var/lib/heybox-source-relay/list-retry.json` 持久保存列表冷却并绑定固定身份。请求前写入中断保护，响应后保存真实期限。损坏、锁冲突或写入失败时停止列表取数，不能删除文件或换身份解除限制。

## 服务器连接

在 Oracle 创建专用系统账号 `heybox-source-tunnel`，在其 `0700` 私有目录 `/var/lib/heybox-source-tunnel/` 生成专用 SSH 密钥。私钥只留在 Oracle，权限 `0600`，不复用管理电脑的密钥。

在主节点创建 SSH 账号 `heybox-relay`，为 Oracle 公钥设置以下授权选项：

```text
from="ORACLE_PUBLIC_IP",restrict,port-forwarding,permitopen="127.0.0.1:8790",command="/usr/bin/false" ssh-ed25519 PUBLIC_KEY
```

在主节点的 `sshd_config.d` 限制该账号：

```text
Match User heybox-relay
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:8790
    AllowStreamLocalForwarding no
    PermitTTY no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
```

保留原管理连接，用 `sshd -t` 校验后 reload SSH。该账号只允许指定 TCP 转发，不提供终端、远程命令、反向转发或其它目标端口。

在 Oracle 安装 [`source-tunnel.conf.example`](../../ops/source-tunnel.conf.example) 为 `/etc/heybox-source-tunnel/config`，填写主节点地址。通过可信管理连接核对主节点 SSH 主机公钥，写入 `/etc/heybox-source-tunnel/known_hosts`，保持严格主机密钥验证。

安装并启动 [`heybox-source-tunnel.service`](../../ops/heybox-source-tunnel.service)。转发仅监听 Oracle 的 `127.0.0.1:8790`，由服务器自行保持和重连。网站不得对隧道或远端健康设置启动硬依赖。

## 主站配置

经加密连接安全传递专用令牌，在 Oracle 创建 root 持有、权限 `0600` 的环境文件，并通过主站 systemd drop-in 的 `EnvironmentFile` 加载：

```dotenv
HEYBOX_PRIMARY_SOURCE_URL=http://127.0.0.1:8790
HEYBOX_PRIMARY_SOURCE_TOKEN=<与主节点相同的专用令牌>
HEYBOX_PRIMARY_SOURCE_NAME=aliyun
```

名称只用于日志，允许以小写字母开头、最多 32 位的小写字母、数字、下划线或连字符，不得与已配置的 `oracle`、`deno` 重名。地址和令牌必须成对配置；跨服务器加密由 SSH 承担。

保留已有 `HEYBOX_GUEST_DETAIL_URL/TOKEN` 与 `HEYBOX_DETAIL_RELAY_URL/TOKEN`。主站沿用正式版本标签与构建检查，Deno 也固定已验证提交。先在不启动数据库和调度的候选进程验证取数，再接入正式主站。

`heybox_list_attempt`、`heybox_detail_attempt` 日志以 `route` 区分来源。验收包括真实列表、完整正文、评论、普通业务轮询与错误状态恢复。测试通知使用原有测试通道，不添加测试工作区记录。

## 到期停用

主节点到期或失联会自动回退。恢复探测可能增加一次有限等待并消耗详情预算；备用出口也受限时会保留任务等待，不能保证无条件成功。

确定不再使用时，成对移除主站的 `HEYBOX_PRIMARY_SOURCE_URL/TOKEN` 及可选名称，正常重启并等待在途操作结束，核对取数使用 Oracle 且不再探测主节点。随后停止、禁用专用转发服务，移除不再使用的公钥授权与专用凭据。网站入口、业务库和通知配置不搬迁。

## 更换供应商

1. 新机安装相同已验证版本和官方库，创建相同目录及专用账号，检查网络。
2. 停止旧主节点取数入口和 SDK，等待在途请求结束，主站此时自动回退。安全迁移完整 SDK 状态目录、列表状态目录、固定列表身份和私有环境文件，保持权限并调整新机账号所有权。旧、新机不得同时使用同一迁移身份取数。
3. 从新机可信管理连接核对 SSH 主机公钥，配置受限的 Oracle 公钥授权，修改 Oracle 隧道的目标地址和固定主机公钥。可调整日志名称，无需修改应用代码。
4. 启动新机服务和隧道，验证真实取数、身份及冷却恢复，再观察普通轮询恢复优先使用新机。
5. 需要回滚时先停止新机，将最新状态迁回旧机再恢复连接，不能用旧备份覆盖最新验证码或冷却。切换稳定后清理旧授权和不用的副本。

`show_captcha` 仍需官方验证；部署与回退能力不保证任何出口永久免验证。
