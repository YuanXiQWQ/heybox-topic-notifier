#!/usr/bin/env bash
# 在临时目录模拟正式版本、进程和回环响应，验证版本同步、回滚与中断恢复。
set -euo pipefail
script=$(cd "$(dirname "$0")" && pwd)/sync_sdk.sh
export sandbox
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
cd "$sandbox"
web=$sandbox/web
sdk=$sandbox/sdk
sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
site=$web/releases/$sha-3.15.2
previous=$sdk/releases/previous
mkdir -p bin locks proc/{1,2} "$site"/{src,tools/native-sdk/src} "$previous"/tools/native-sdk/{src,target/classes,target/lib}
touch "$site"/{src/sdk_details.ts,deno.json,deno.lock,tools/native-sdk/verification_worker.ts,tools/native-sdk/pom.xml}
touch "$previous"/tools/native-sdk/{pom.xml,target/classes/NativeSdkRuntime.class}
touch identity.json
echo configured > verification.env
echo "$sha" > "$web/production-deployed-sha"
ln -s "$site" "$web/current"
ln -s "$site" proc/1/cwd
ln -s "$previous" "$sdk/current"
ln -s "$previous" proc/2/cwd
sed -e "s|/opt/heybox-topic-notifier|$web|g" -e "s|/opt/heybox-sdk-details|$sdk|g" \
  -e "s|/var/lib/heybox-sdk-details|$sandbox|g" -e "s|/etc/heybox-topic-notifier|$sandbox|g" \
  -e "s|/run/lock/|$sandbox/locks/|g" -e "s|/proc/|$sandbox/proc/|g" "$script" > sync.sh
cat > bin/systemctl <<'SH'
#!/usr/bin/env bash
set -eu
case $1 in
  show) if [[ $2 == heybox-topic-notifier ]]; then echo 1; else echo 2; fi ;;
  start)
    target=$(readlink "$sandbox/sdk/current")
    echo "$target" >> "$sandbox/starts"
    ln -sfn "$target" "$sandbox/proc/2/cwd"
    ;;
esac
SH
cat > bin/curl <<'SH'
#!/usr/bin/env bash
case ${!#} in
  */healthz) echo '{"ok":true}' ;;
  *8788/v1/verification) echo 401 ;;
  *28794/v1/verification)
    if [[ -e $sandbox/broken && $(readlink "$sandbox/sdk/current") != */previous ]]; then echo 404; else echo 403; fi ;;
esac
SH
ln -s /bin/true bin/sleep
ln -s /bin/true bin/runuser
chmod +x bin/curl bin/systemctl
export PATH="$sandbox/bin:$PATH"
touch broken
if bash sync.sh; then exit 1; fi
[[ $(readlink "$sdk/current") == "$previous" && $(<"$sdk/failed-sha") == "$sha" ]]
if bash sync.sh; then exit 1; fi
[[ $(wc -l < starts) == 2 ]]
rm broken "$sdk/failed-sha"
bash sync.sh
bash sync.sh
[[ $(readlink "$sdk/current") == "$sdk/releases/$sha" && $(wc -l < starts) == 3 ]]
echo "$previous $sha" > "$sdk/pending"
if bash sync.sh; then exit 1; fi
[[ $(readlink "$sdk/current") == "$previous" && ! -e $sdk/pending ]]
echo "SDK sync checks passed"
