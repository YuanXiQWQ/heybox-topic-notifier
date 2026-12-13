# 服务器独立详情服务

`src/sdk_details.ts` 在 Linux 服务器上运行官方 ARM64 原生 SDK，通过 Java/unidbg
提供其所需的 JNI 接口。它不需要常驻 Android 系统、本地电脑、ADB、SSH
反向隧道或个人小黑盒账号。主服务继续负责列表、匹配、数据库和通知，详情服务只监听
`127.0.0.1:8788`。

## 安装

需要 Linux x86_64、Java 21、Deno 2 和 Maven。构建时固定代码提交，运行目录使用
`/opt/heybox-sdk-details/releases/<commit>`，`current`
指向该目录。此独立服务的升级不替换网站正式发行版本。

1. 在该提交的源码目录执行
   `mvn -B -f tools/native-sdk/pom.xml compile dependency:copy-dependencies -DoutputDirectory=target/lib`。保留
   `target/classes`、`target/lib` 和 `public-cert.txt`。
2. 从合法取得的官方小黑盒 **1.3.400/build1149** APK 提取
   `lib/arm64-v8a/libsmsdk.so`，安装到
   `/opt/heybox-sdk-details/libsmsdk.so`。SHA-256 必须为
   `294fdbaeea83a95c2de92fb608f82228c8041149ce539152a261d85433d4136c`，运行器拒绝其它文件。原生库、APK、依赖构建产物和私密状态不纳入本仓库。
3. 创建系统账号 `heybox-sdk`，将 `/var/lib/heybox-sdk-details` 和
   `/var/cache/heybox-sdk-details` 交给该账号，权限 `0700`。源码和运行库由 root
   持有，运行账号只读。
4. 创建 root 持有的 `0600` 环境文件
   `/etc/heybox-topic-notifier/native-details.env`，设置独立的
   `HEYBOX_GUEST_DETAIL_TOKEN`（至少 32 字符）。主服务使用相同密钥及
   `HEYBOX_GUEST_DETAIL_URL=http://127.0.0.1:8788/v1/details`，通过其 systemd
   `EnvironmentFile` 加载。不要将密钥写入命令行、Git、日志或聊天。
5. 安装 `ops/heybox-sdk-details.service`。使用 unit
   中的同一账号、路径和环境，先执行一次
   `deno cache src/sdk_details.ts`，再以相同运行权限执行
   `src/sdk_details.ts --initialize`。初始化是显式的一次性操作；已有身份时该命令拒绝覆盖。
6. 执行
   `systemctl daemon-reload`、`systemctl enable --now heybox-sdk-details.service`。详情来源在首次请求时注册
   SDK，后续直接复用持久令牌。

unit 将内存限制为 320 MiB、CPU 限制为 75%。JVM 只在注册或续期时启动，最大堆 128
MiB，单次采集限时 20 秒。需为主应用和操作系统保留额外内存。无图形桌面要求。

## 随正式站自动升级

在与网站同机且已安装 SDK 和验证服务的节点上，将 `ops/sync_sdk.sh` 安装到
`/usr/local/lib/heybox-deploy/sync_sdk.sh`，将 `ops/heybox-sdk-sync.service` 和
`ops/heybox-sdk-sync.timer` 安装到 `/etc/systemd/system/`。文件归 root 持有。
执行 `systemctl daemon-reload`、`systemctl start heybox-sdk-sync.service` 和
`systemctl enable --now heybox-sdk-sync.timer`。定时器每五分钟检查一次。

部署器核对正式站通过健康检查后写入的提交号、发行链接和进程工作目录。
版本发生变化时先准备依赖，再切换 SDK 和验证服务，检查两个进程的版本、健康接口和验证入口。
若 Java 源码或 Maven 配置变化，需要按安装步骤为目标提交预构建运行库。系统服务文件和部署器由管理员单独安装。

使用 `journalctl -u heybox-sdk-sync.service` 检查结果。切换失败会恢复旧目录，切换中断会在下次检查时恢复。
同一失败提交暂停自动重试。解决故障并核对目标提交后，移除
`/opt/heybox-sdk-details/failed-sha` 并手动启动同步服务即可重试。

## 身份、冷却与恢复

`identity.json` 保存固定绑定、SDK
会话、缓存令牌及注册冷却，使用完整性摘要、原子替换和独占锁。`detail-retry.json`
独立保存详情请求冷却，`captcha.json` 保存尚待确认的官方挑战及原帖子绑定。
目录应与账号数据一样保护；备份或迁移必须停服务并完整保留这些文件，不得仅复制令牌或重建身份来跳过冷却。

普通重启复用现有身份，不按任意缓存时长换发令牌。上游明确返回 `lack_token`
后，在冷却结束时用同一绑定和 SDK 会话重新注册。验证码、限流不触发身份更换或 SDK
刷新；请求中途退出也保留预写的冷却。身份缺失、损坏或锁被占用时停止运行，不能自动创建替代身份。

需要人工主动刷新时，先停止服务，在相同账号及 unit 环境下运行
`src/sdk_details.ts --refresh`，然后重启服务。该入口仍遵守持久冷却，并保留现有身份。主动刷新成功不能等同于已经验证自然过期。

检查 `systemctl status heybox-sdk-details` 和
`journalctl -u heybox-sdk-details`。日志只记录状态，不应包含 SDK
标识、原生报文或服务密钥。验收应经主服务的实际详情链路确认
正文及实际返回的评论和回复。`detailsComplete` 只表示取得完整正文。设置页中每套匹配配置
可分别设置评论上限和评论回复上限（各自默认 20，最多 60）。只显示实际参与匹配的位置对应的上限。
回访默认开启，间隔默认 360 分钟。仅匹配标题时无需回访，关闭回访也会停用评论变化触发的提前检查。
超过 20 条时按需继续请求，每页共享原有请求额度和冷却。请同步升级详情服务和中继，
通过主服务日志中的 `heybox_detail_attempt` 核对页码及收到的评论和回复数量。

回访只在轮询时检查仍出现在列表中的帖子。列表提供的评论数或最近回复时间有变化时，
启用评论或回复匹配的配置可在短缓存失效后提前检查。尚未完成的帖子可在队列中重试。
每套配置默认自首次判断起最多回访 24 小时、每帖最多 4 次，提前检查也计次。
已命中的帖子仅刷新内容，沿用已消耗的次数，不再调用 AI 或重复发送命中通知。

AI 和混合模式每次回访最多调用一次 AI，失败后重试也消耗单帖回访次数。
新帖与回访共用每套配置的每日 API 调用上限（默认 500 次），失败请求也计数。
达到上限后，新帖可能需要等到次日再判断。排队等待额度或分页不会重复扣除回访次数。
每日额度按 UTC 零点重置，单帖计数随判定缓存保留，重置判定配置或缓存被淘汰后可能重新首判。

回访按字段和评论内容去重，评论换序不会重复送审。混合模式只对变化内容做关键词预筛。
同时启用评论与回复时，新增回复可附带所属主评论的摘要供 AI 理解上下文。
同一配置的接口连续失败 3 次后先暂停 15 分钟，继续失败则逐次延长至最多 60 分钟。

## 上游要求人机验证

日志中的 `show_captcha` 表示小黑盒要求官方人机验证，不等于 SDK 令牌过期。
`sdk_captcha_required` 表示挑战已保存到私有目录；服务仍遵守十五分钟的限制，
不会自动刷新身份、伪造验证回执或把验证码页面的成功回调当作详情恢复。
上游可能再次要求验证，本服务不能保证匿名取数永远免验证。

### 从管理员面板验证

在每个需要支持人工验证的 SDK 节点上安装 Google Chrome，保留浏览器沙箱。创建无登录权限的独立系统账号 `heybox-verification`，允许它读取当前版本的源码与锁文件，不授予 SDK 状态、原生库、网站数据库或通知凭据的访问权。以该账号设置 `DENO_DIR=/var/cache/heybox-verification`，在发行目录执行 `deno cache --frozen tools/native-sdk/verification_worker.ts`，确保独立缓存目录归该账号所有。

在节点本机用安全随机源生成独立的至少 32 字节密钥，以十六进制形式将 `HEYBOX_VERIFICATION_TOKEN` 配置在仅 root 可读的 `/etc/heybox-topic-notifier/verification.env`。每台服务器使用不同的值，只由同机的 SDK 和验证服务共享。安装同版本的 `ops/heybox-sdk-details.service` 和 `ops/heybox-verification.service`，重新加载 systemd，启动验证服务并重启 SDK。先更新杭州私有中继及两台 SDK，再更新网站与 Deno 备用。更新时保留身份目录和冷却检查点。未配置验证服务时可继续使用下方维护流程。

验证服务只监听本机回环端口 28794，不开放公网端口。网站使用原有私有取数连接。仅在管理员完成动态码解锁并点击验证时启动隔离 Chrome。每次最长 5 分钟，空闲 45 秒后清理。当前挑战由所在节点独占，普通取数继续尝试其它出口。Deno 备用仅报告故障类别，不提供此验证入口。

已绑定验证器的管理员首次进入面板时，会先看到独立的身份验证页。填满动态码后自动提交。从故障通知进入时，验证成功后继续打开对应故障。授权自验证成功起有效 30 分钟，刷新不会延长。退出登录或退出原生应用后需要重新验证，隐藏到托盘或切到后台可继续使用剩余时间。

管理员面板默认在连续受影响 15 分钟后提醒。可按持续时间、实际失败轮次或两者的任一或全部条件触发。两个条件都关闭时不提示。应用通知仅发给管理员，仍受各设备的通知设置控制。验证由管理员亲自完成，只有原身份确认取数成功或普通轮询恢复完整详情才会自动清除故障。升级后请同时检查正常轮询和待补详情，勿仅凭页面回调判断恢复。

在管理员面板完成人机验证、原节点确认成功后，服务器立即安排一轮补查。所有开启自动轮询且当前时段允许轮询的账号都会参加。已在查询的账号先完成当前请求，再使用最新设置补查。补查后按正常间隔继续轮询。

因本次验证受阻的待查帖子会提前重试，包括已经离开最新列表的帖子。每轮仍遵守取数限额、AI 每日额度和通知去重规则，积压较多时可能分多轮完成。没有记录故障编号的旧条目保留原重试时间。

### 使用维护工具验证

需要处理时，先停止 `heybox-sdk-details.service`，保留主服务运行，
避免处理期间原挑战被下一次轮询替换。随后在服务器完成以下操作：

1. 准备独立普通账号拥有、权限 `0700` 的临时目录，把
   `/var/lib/heybox-sdk-details/captcha.json` 复制为该目录的
   `challenge.json`，文件权限 `0600`。只复制挑战文件，不复制身份或服务密钥。
2. 安装官方 Google Chrome，按仓库锁文件缓存
   `tools/native-sdk/captcha-browser.ts` 的依赖。以该普通账号启动
   `deno run --allow-all tools/native-sdk/captcha-browser.ts <临时目录绝对路径>`。
   应放在限内存的临时 systemd unit 中（建议 384 MiB），同时给主应用留出内存。
   工具保持 Chrome 沙箱，只监听 `127.0.0.1:28793`，最多运行三十分钟。
3. 从管理电脑建立 `ssh -N -L 127.0.0.1:28793:127.0.0.1:28793 <服务器>`， 打开
   `http://127.0.0.1:28793/`，完成官方验证码。
   浏览器实际运行在服务器；管理电脑和浏览器均不是日常取数依赖。
4. 工具将回执写入临时目录的 `proof.json`，不显示或记录票据。 在四分钟内，用正式
   unit 的同一账号、工作目录、环境和 Deno 权限运行
   `src/sdk_details.ts --confirm-captcha`，通过标准输入传入该文件。
   不把回执放在命令行、日志或聊天中。命令通过独占锁校验当前挑战，
   只向原帖发送一次 `captcha_type=confirm` 请求，保留原绑定、会话和 SDK 令牌。
5. 只有 `sdk_captcha_confirmation` 的 `accepted: true` 才表示原帖返回
   完整详情或明确删除状态。过期、重复、被替换的回执及 `trerror_` 容灾票据
   均被拒绝；失败不会清除详情冷却。
6. 无论验证成功与否，都重新启动 SDK 服务。关闭临时浏览器 unit 和 SSH 转发，
   删除临时目录及票据。继续观察主服务的普通 `oracle` 取数成功和业务报警恢复，
   不通过重启主服务清空退避。验证失败时保留真实报警，不能把未完成正文当成成功。

这套工具用于按需维护，不需要常驻 Android、模拟器或图形桌面。

## 本地验证

`deno task check` 包含故障恢复单元测试和磁盘身份集成测试。Java 部分使用 Maven
构建；真实原生注册与取数需要上述官方库和服务器环境。离线测试使用合成身份，不访问上游。
