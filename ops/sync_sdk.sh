#!/usr/bin/env bash
# 同步已验收的本机正式版本。只切换只读软件目录，身份、挑战和冷却由原服务持有。
set -Eeuo pipefail
umask 077
web=/opt/heybox-topic-notifier
sdk=/opt/heybox-sdk-details
units=(heybox-sdk-details heybox-verification)
exec 9>/run/lock/heybox-deploy.lock
flock -n 9 || exit 0

# /**
# 检查进程工作目录，防止把旧进程的健康响应误认为新版本已启动。
# @param {string} $1 服务名称。
# @param {string} $2 预期发行目录。
# @return {number} 进程符合预期时退出状态为零。
# */
running() {
  local pid
  pid=$(systemctl show "$1" -p MainPID --value) || return 1
  [[ $pid =~ ^[1-9][0-9]*$ && $(readlink -f "/proc/$pid/cwd") == "$2" ]]
}

# /**
# 验证回环健康、验证路由及鉴权边界，不提交挑战或发起取数。
# @param {string} $1 预期发行目录。
# @return {number} 两个服务均通过检查时退出状态为零。
# */
healthy() {
  local http=(curl --noproxy '*' --silent --max-time 3)
  running heybox-sdk-details "$1" && running heybox-verification "$1" &&
    "${http[@]}" --fail http://127.0.0.1:8788/healthz | grep -Eq '"ok" *: *true' &&
    [[ $("${http[@]}" -X POST -o /dev/null -w '%{http_code}' http://127.0.0.1:8788/v1/verification) == 401 ]] &&
    [[ $("${http[@]}" -X POST -o /dev/null -w '%{http_code}' http://127.0.0.1:28794/v1/verification) == 403 ]]
}

# /**
# 两个服务共用同一版本链接，停止后统一切换并等待启动稳定。
# @param {string} $1 已完成预检的目标发行目录。
# */
activate() {
  local target=$1
  [[ $target == "$sdk/releases/"* && -d $target && $(realpath "$target") == "$target" ]]
  systemctl stop "${units[@]}"
  ln -sfn "$target" "$sdk/current.next"
  mv -Tf "$sdk/current.next" "$sdk/current"
  systemctl reset-failed "${units[@]}"
  systemctl start "${units[@]}"
  for attempt in {1..30}; do
    if healthy "$target"; then
      sleep 2
      if healthy "$target"; then return 0; fi
    fi
    sleep 1
  done
  return 1
}

# /**
# 上次切换被中断或新服务启动失败时恢复原版本。失败提交留待人工检查。
# */
restore() {
  local previous revision
  read -r previous revision < "$sdk/pending"
  printf '%s\n' "$revision" > "$sdk/failed-sha"
  activate "$previous"
  rm -f "$sdk/pending"
  echo "Restored SDK services: $previous" >&2
}

if [[ -f $sdk/pending ]]; then restore; exit 1; fi
revision=$(<"$web/production-deployed-sha")
[[ $revision =~ ^[0-9a-f]{40}$ ]]
source_dir=$(readlink -f "$web/current")
[[ $source_dir == "$web/releases/$revision-"* ]]
running heybox-topic-notifier "$source_dir"
previous=$(readlink -f "$sdk/current")
[[ $previous == "$sdk/releases/"* && -d $previous ]]
release=$sdk/releases/$revision
if [[ $previous == "$release" ]]; then
  healthy "$release"
  echo "SDK services current: $revision"
  exit 0
fi
if [[ -f $sdk/failed-sha && $(<"$sdk/failed-sha") == "$revision" ]]; then
  echo "SDK revision requires manual review: $revision" >&2
  exit 1
fi
[[ -f /var/lib/heybox-sdk-details/identity.json && -s /etc/heybox-topic-notifier/verification.env ]]
native=tools/native-sdk
[[ -f $source_dir/src/sdk_details.ts && -f $source_dir/$native/verification_worker.ts ]]
stage=$(mktemp -d "$sdk/releases/.prepare.XXXXXXXX")

# /**
# 仅清理本次准备目录，切换中途失败时依据持久记录恢复。
# */
finish() {
  local code=$?
  trap - EXIT
  if [[ -d $stage && $stage == "$sdk/releases/.prepare."* ]]; then rm -rf -- "$stage"; fi
  if [[ -f $sdk/pending ]]; then restore; exit 1; fi
  exit "$code"
}
trap finish EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
if [[ ! -d $release ]]; then
  # Java 源码或依赖改变时须先构建并验收该版本，不能沿用不匹配的字节码。
  cmp "$source_dir/$native/pom.xml" "$previous/$native/pom.xml"
  diff -qr "$source_dir/$native/src" "$previous/$native/src"
  mkdir "$stage/tools"
  cp -r "$source_dir"/{src,deno.json,deno.lock} "$stage/"
  cp -r "$source_dir/$native" "$stage/tools/"
  cp -r "$previous/$native/target" "$stage/$native/"
  chmod -R u=rwX,go=rX "$stage"
  mv -T "$stage" "$release"
fi
[[ -f $release/$native/target/classes/NativeSdkRuntime.class && -d $release/$native/target/lib ]]
cd "$release"
runuser -u heybox-sdk -- env -i PATH=/usr/local/bin:/usr/bin:/bin DENO_DIR=/var/cache/heybox-sdk-details deno cache --frozen src/sdk_details.ts
runuser -u heybox-verification -- env -i PATH=/usr/local/bin:/usr/bin:/bin DENO_DIR=/var/cache/heybox-verification deno cache --frozen tools/native-sdk/verification_worker.ts
printf '%s %s\n' "$previous" "$revision" > "$sdk/pending.next"
mv -T "$sdk/pending.next" "$sdk/pending"
activate "$release"
rm -f "$sdk/pending" "$sdk/failed-sha"
echo "SDK services updated: $revision"
