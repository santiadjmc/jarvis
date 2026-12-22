#!/usr/bin/env bash
set -euo pipefail

apk="${1:?usage: verify_release_apk.sh <apk> [mapping.txt]}"
mapping="${2:-}"
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
analyzer="$sdk/cmdline-tools/latest/bin/apkanalyzer"
apksigner="$(ls "$sdk"/build-tools/*/apksigner 2>/dev/null | sort -V | tail -1)"

pubspec_version="$(sed -n 's/^version: *//p' "$(dirname "$0")/../pubspec.yaml" | head -1)"
want_name="${pubspec_version%%+*}"
want_build="${pubspec_version##*+}"

name="$("$analyzer" manifest version-name "$apk")"
code="$("$analyzer" manifest version-code "$apk")"
echo "version name: $name, code: $code (pubspec $pubspec_version)"
echo "min sdk: $("$analyzer" manifest min-sdk "$apk"), target sdk: $("$analyzer" manifest target-sdk "$apk")"

fail=0
check() {
  if ! eval "$2"; then
    echo "FAIL: $1"
    fail=1
  else
    echo "ok: $1"
  fi
}

check "version name matches pubspec" "[ '$name' = '$want_name' ]"
check "version code ends in the pubspec build number" "[ \$(( $code % 1000 )) -eq $want_build ]"

permissions="$("$analyzer" manifest permissions "$apk")"
for p in POST_NOTIFICATIONS SCHEDULE_EXACT_ALARM RECEIVE_BOOT_COMPLETED INTERNET RECORD_AUDIO; do
  check "permission $p" "grep -q 'android.permission.$p' <<<\"\$permissions\""
done

classes="$("$analyzer" dex packages --defined-only "$apk")"
for c in ScheduledNotificationReceiver ScheduledNotificationBootReceiver NotificationDetails JarvisAccessibilityService JarvisVoiceInteractionService; do
  check "class $c survives shrinking" "grep -q '$c' <<<\"\$classes\""
done

if [ -n "$mapping" ] && [ -f "$mapping" ]; then
  renamed="$(awk '
    /^[^ ]/ { keep = ($0 ~ /^com\.dexterous\.flutterlocalnotifications\./) }
    keep && /^    / && !/\(/ && !/:[0-9]+:/ {
      n = split($0, parts, " -> ")
      if (n == 2) {
        field = parts[1]; sub(/^.* /, "", field)
        if (field != parts[2]) print $0
      }
    }
    keep && /^[^ ]/ {
      split($0, parts, " -> "); sub(/:$/, "", parts[2])
      if (parts[1] != parts[2]) print $0
    }
  ' "$mapping")"
  check "notification plugin classes and fields keep their names" "[ -z \"\$renamed\" ]"
  [ -z "$renamed" ] || echo "$renamed" | head -20
else
  echo "no mapping file given, skipped the rename check"
fi

if [ -x "$apksigner" ]; then
  certs="$("$apksigner" verify --print-certs "$apk" 2>&1 || true)"
  echo "$certs" | grep -E "Signer #1 certificate (DN|SHA-256)" || true
  if grep -q "Android Debug" <<<"$certs"; then
    echo "signing: debug key"
  else
    echo "signing: release key"
  fi
fi

exit "$fail"
