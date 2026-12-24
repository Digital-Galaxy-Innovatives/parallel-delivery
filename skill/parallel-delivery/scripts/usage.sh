#!/usr/bin/env bash
# Report local agent usage and active limit hits. Reads delivery.yml and local records only.
set -uo pipefail

only="" preflight=0
while [ $# -gt 0 ]; do
  case "$1" in
    --agent)
      if [ $# -lt 2 ] || [[ $2 == -* ]]; then
        echo 'usage: --agent requires a value' >&2
        exit 1
      fi
      only=$2; shift ;;
    --preflight) preflight=1 ;;
    *) echo "usage: unknown option $1" >&2; exit 1 ;;
  esac
  shift
done

root=$(git rev-parse --show-toplevel 2>/dev/null) || root=""
cfg="$root/delivery.yml"
if [ -z "$root" ] || [ ! -f "$cfg" ] || [ ! -r "$cfg" ]; then
  echo 'usage: could not read delivery.yml from this project' >&2
  exit 1
fi
clean() { sed 's/[[:space:]]\{1,\}#.*$//; s/^[[:space:]]*//; s/^#.*$//; s/[[:space:]]*$//'; }
# delivery.yml without the byte order mark and carriage returns some Windows editors save: the mark would hide the key on
# the first line, and each value would end in a carriage return.
settings() { LC_ALL=C sed $'1s/^\xef\xbb\xbf//' "$cfg" | tr -d '\r'; }
get() { settings | sed -n "s/^$1:[[:space:]]*//p" | head -1 | clean; }
# Names each line that has one of these keys in other letter case or with a space before the colon. A setting is read as
# "key:" exactly, so such a line would be passed over without a word. The same in every script and its twin.
misspelt() {
  settings | LC_ALL=C awk -v keys="$*" '
    BEGIN { n = split(keys, k, " "); for (i = 1; i <= n; i++) right[tolower(k[i])] = k[i] }
    match($0, /^[A-Za-z0-9_.-]+[ \t]*:/) {
      key = name = substr($0, 1, RLENGTH - 1); sub(/[ \t]+$/, "", name); name = tolower(name)
      if ((name in right) && key != right[name])
        printf "delivery.yml line %d: \047%s:\047 is not read. Write \047%s:\047, in this letter case and with no space before the colon.\n", NR, key, right[name]
    }'
}
wrong=$(misspelt usage_limit agents)
[ -z "$wrong" ] || { echo "$wrong" >&2; exit 1; }

export LC_ALL=C
hour=3600 day=86400 week=604800 five_hours=18000
now=${PARALLEL_DELIVERY_USAGE_NOW:-$(date +%s)}
if [[ ! $now =~ ^[0-9]{1,12}$ ]] || ((10#$now > 253402300799)); then
  echo 'usage: expected Unix seconds in PARALLEL_DELIVERY_USAGE_NOW' >&2
  exit 1
fi
now=$((10#$now))
limit=$(get usage_limit)
[[ $limit =~ ^([5-9][0-9]|100)$ ]] || limit=90
agents=$(get agents)
IFS=',' read -r -a raw_agents <<<"${only:-$agents}"
items=()
want_codex=0 want_claude=0
for raw in "${raw_agents[@]+"${raw_agents[@]}"}"; do
  item=$(printf '%s\n' "$raw" | clean)
  [ -n "$item" ] || continue
  items+=("$item")
  case "${item%%:*}" in codex) want_codex=1 ;; claude) want_claude=1 ;; esac
done

# GNU coreutils (including Git Bash) and the BSD utilities on macOS.
gnu=0
date -u -d '@0' +%s >/dev/null 2>&1 && gnu=1
epoch() {
  local value=$1
  if [[ $value =~ ^[0-9]{1,12}$ ]] && ((10#$value <= 253402300799)); then
    printf '%s\n' "$((10#$value))"
  elif [[ $value =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})$ ]]; then
    if [ "$gnu" = 1 ]; then date -u -d "$value" +%s 2>/dev/null
    else
      value=$(printf '%s\n' "$value" | sed -E 's/\.[0-9]+//; s/Z$/+0000/; s/([+-][0-9]{2}):([0-9]{2})$/\1\2/')
      date -j -u -f '%Y-%m-%dT%H:%M:%S%z' "$value" +%s 2>/dev/null
    fi
  fi
}
at_utc() {
  if [ "$gnu" = 1 ]; then date -u -d "@$1" "$2"; else date -u -r "$1" "$2"; fi
}
format_epoch() { at_utc "$1" '+%Y-%m-%dT%H:%M:%SZ'; }

recent_files() { # folder [seconds back, default a week]
  [ -d "$1" ] || return 0
  if find "$1" -prune -printf '' >/dev/null 2>&1; then
    find "$1" -type f -name '*.jsonl' -printf '%T@ %p\n'
  elif stat -c '%Y %n' "$1" >/dev/null 2>&1; then
    find "$1" -type f -name '*.jsonl' -exec stat -c '%Y %n' {} +
  else
    find "$1" -type f -name '*.jsonl' -exec stat -f '%m %N' {} +
  fi 2>/dev/null | awk -v min="$((now-${2:-$week}))" -v max="$now" 'int($1) >= min && int($1) <= max' |
    sort -k1,1nr -k2 | cut -d ' ' -f 2-
}

# Read JSON structurally so quoted user text cannot be mistaken for a field.
# Store scalar values and types by path. Only the fields emitted below leave awk.
read_json() {
  awk -v mode="$1" '
  function spaces() { while (substr(json, pos, 1) ~ /[[:space:]]/) pos++ }
  function string(    start, c, escape, out) {
    start = ++pos
    while (pos <= length(json)) {
      c = substr(json, pos++, 1)
      if (c == "\"") return out substr(json, start, pos - start - 1)
      if (c != "\\") continue
      out = out substr(json, start, pos - start - 1)
      escape = substr(json, pos++, 1)
      if (escape == "u") {
        c = substr(json, pos, 4)
        if (length(c) != 4 || c ~ /[^[:xdigit:]]/) bad = 1
        out = out unicode(c)
        pos += 4
      } else if (escape ~ /^[btnfr]$/) out = out " "
      else if (escape ~ /^["\\\/]$/) out = out escape
      else bad = 1
      start = pos
    }
    bad = 1
  }
  function unicode(hex,    i, code, digit) {
    for (i = 1; i <= 4; i++) {
      digit = index("0123456789abcdef", tolower(substr(hex, i, 1))) - 1
      code = code * 16 + digit
    }
    if (code < 32) return " "
    if (code < 128) return sprintf("%c", code)
    if (code < 2048) return sprintf("%c%c", 192 + int(code / 64), 128 + code % 64)
    return sprintf("%c%c%c", 224 + int(code / 4096), 128 + int(code / 64) % 64, 128 + code % 64)
  }
  function value(path, depth,    c, closeChar, key, child, n) {
    if (bad || depth > 64) { bad = 1; return }
    spaces()
    c = substr(json, pos, 1)
    type[path] = c
    if (c == "\"") { data[path] = string(); return }
    if (c == "{" || c == "[") {
      closeChar = c == "{" ? "}" : "]"
      pos++
      spaces()
      if (substr(json, pos, 1) == closeChar) { pos++; return }
      while (!bad) {
        if (c == "{") {
          if (substr(json, pos, 1) != "\"") { bad = 1; break }
          key = string()
          spaces()
          if (substr(json, pos++, 1) != ":") { bad = 1; break }
        } else key = ++n
        child = path SUBSEP key
        value(child, depth + 1)
        spaces()
        if (substr(json, pos, 1) == closeChar) { pos++; return }
        if (substr(json, pos++, 1) != ",") { bad = 1; break }
        spaces()
      }
      return
    }
    if (match(substr(json, pos), /^(null|true|false|-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?)/)) {
      data[path] = substr(json, pos, RLENGTH)
      if (c == "-" || c ~ /[0-9]/) type[path] = "number"
      pos += RLENGTH
    } else bad = 1
  }
  function parse(text) {
    for (p in data) delete data[p]
    for (p in type) delete type[p]
    json = text; pos = 1; bad = 0
    sub(/^\357\273\277/, "", json)
    value("", 0)
    spaces()
    return !bad && pos > length(json) && type[""] == "{"
  }
  function field(x,    v) {
    v = data[x]
    gsub(/[[:cntrl:]]/, " ", v)
    return v == "" ? "-" : v
  }
  function number(x,    n) {
    if (type[x] != "number") return "-"
    n = data[x] + 0
    return n >= 0 && n < 1e308 ? sprintf("%.15g", n) : "-"
  }
  function windows(path, percent,    s, l, short, long) {
    s = number(path SUBSEP "five_hour" SUBSEP percent)
    l = number(path SUBSEP "seven_day" SUBSEP percent)
    short = field(path SUBSEP "five_hour" SUBSEP "resets_at")
    long = field(path SUBSEP "seven_day" SUBSEP "resets_at")
    printf "reading\t%s\t%s\t%s\t%s\t%s\n", field(SUBSEP "updated_at"), s, short, l, long
  }
  function codex(    payload, limits, key, i, minutes, s, l, sr, lr, info, body, code, message, reset) {
    payload = SUBSEP "payload"
    limits = payload SUBSEP "rate_limits"
    if (type[limits] != "{") limits = SUBSEP "rate_limits"
    if (mode == "codex" && type[limits] == "{") {
      s = l = sr = lr = "-"
      for (i = 1; i <= 2; i++) {
        key = limits SUBSEP (i == 1 ? "primary" : "secondary")
        minutes = key SUBSEP "window_minutes"
        if (type[minutes] != "number") continue
        if (data[minutes] + 0 == 300) {
          s = number(key SUBSEP "used_percent")
          sr = field(key SUBSEP "resets_at")
        }
        if (data[minutes] + 0 == 10080) {
          l = number(key SUBSEP "used_percent")
          lr = field(key SUBSEP "resets_at")
        }
      }
      reading = sprintf("reading\t%s\t%s\t%s\t%s\t%s", field(SUBSEP "timestamp"), s, sr, l, lr)
    }
    if (data[SUBSEP "type"] != "error" && data[payload SUBSEP "type"] != "error") return
    info = payload SUBSEP "codex_error_info"
    body = payload SUBSEP "error"
    code = tolower(data[payload SUBSEP "code"] "|" data[body SUBSEP "code"] "|" data[info] "|" data[SUBSEP "code"])
    message = data[payload SUBSEP "message"]
    if (message == "") message = data[body SUBSEP "message"]
    if (message == "") message = data[SUBSEP "message"]
    if (code !~ /(^|\|)(usage|rate)_limit_(reached|exceeded)(\||$)/ &&
        tolower(message) !~ /(you(\047ve| have) hit your .*limit|usage[ _-]limit|rate[ _-]limit|too many requests|(^|[^0-9])429([^0-9]|$))/) return
    reset = field(payload SUBSEP "resets_at")
    if (reset == "-") reset = field(body SUBSEP "resets_at")
    if (reset == "-") reset = field(SUBSEP "resets_at")
    gsub(/[[:cntrl:]]/, " ", message)
    printf "hit\t%s\tcodex\t18000\t%s\t%s\n", field(SUBSEP "timestamp"), reset, message
  }
  function claude(    prefix, content, i, text, splitAt) {
    if (data[SUBSEP "type"] != "assistant") return
    prefix = SUBSEP "message" SUBSEP "content"
    for (i = 1; (prefix SUBSEP i) in type; i++) {
      content = prefix SUBSEP i
      if (data[content SUBSEP "type"] != "text") continue
      text = field(content SUBSEP "text")
      if (tolower(text) !~ /^[[:space:]]*you(\047ve|’ve| have) hit your (5-hour|session) limit[[:space:]]*·/) continue
      splitAt = index(text, "·")
      printf "hit\t%s\tclaude\t18000\t-\t%s\n", field(SUBSEP "timestamp"), substr(text, splitAt + length("·"))
    }
  }
  mode == "snapshot" { document = document $0 "\n"; next }
  mode == "claude" && (!index($0, "\"assistant\"") || !index(tolower($0), "hit your")) { next }
  mode == "codex" && !index($0, "\"rate_limits\"") && !index($0, "\"error\"") { next }
  mode == "errors" && !index($0, "\"error\"") { next }
  parse($0) { if (mode == "claude") claude(); else codex() }
  END {
    if (mode == "snapshot" && parse(document)) windows("", "used_percentage")
    else if (reading != "") print reading
  }' <"$2"
}

# Interpret printed wall times with this machine's current UTC offset.
offset=$(date +%z)
offset_seconds=0
if [[ $offset =~ ^([-+])([0-9]{2})([0-9]{2})$ ]]; then
  offset_seconds=$((10#${BASH_REMATCH[2]} * hour + 10#${BASH_REMATCH[3]} * 60))
  [ "${BASH_REMATCH[1]}" != - ] || offset_seconds=$((-offset_seconds))
fi
# Claude prints reset times in this computer's own zone, so the zone name in the text is not compared.
hit_reset() {
  local text=$1 at=$2 length=$3 result ymd year month month_num day_num hours minutes clock meridiem
  text=${text%%·*} # Claude may add more after the time: "· out of usage credits"
  shopt -s nocasematch
  local pattern='(resets( at)?|try again at)[[:space:]]+(([A-Za-z]{3})[[:space:]]+([0-9]{1,2}),?[[:space:]]+)?([0-9]{1,2})(:([0-9]{2}))?[[:space:]]*([aApP][mM])([[:space:]]*\(([^)]+)\))?[[:space:]]*[.!]?[[:space:]]*$'
  if [[ ! $text =~ $pattern ]]; then echo "$((at+length))"; return; fi
  month=${BASH_REMATCH[4]}; day_num=${BASH_REMATCH[5]}
  hours=$((10#${BASH_REMATCH[6]})); minutes=${BASH_REMATCH[8]:-00}
  meridiem=${BASH_REMATCH[9]}
  if ((hours < 1 || hours > 12 || 10#$minutes > 59)); then
    echo "$((at+length))"; return
  fi
  hours=$((hours % 12))
  [[ $meridiem != [pP]* ]] || hours=$((hours+12))
  printf -v clock '%02d:%s:00%s' "$hours" "$minutes" "$offset"
  ymd=$(at_utc "$((at+offset_seconds))" '+%Y-%m-%d')
  if [ -n "$month" ]; then
    month_num=$(printf '%s' "$month" | tr '[:upper:]' '[:lower:]')
    case "$month_num" in
      jan) month_num=01 ;; feb) month_num=02 ;; mar) month_num=03 ;; apr) month_num=04 ;;
      may) month_num=05 ;; jun) month_num=06 ;; jul) month_num=07 ;; aug) month_num=08 ;;
      sep) month_num=09 ;; oct) month_num=10 ;; nov) month_num=11 ;; dec) month_num=12 ;;
      *) echo "$((at+length))"; return ;;
    esac
    year=${ymd%%-*}
    if [ "$month_num" = 01 ] && [[ $ymd == ????-12-* ]]; then year=$((10#$year+1)); fi
    printf -v ymd '%s-%s-%02d' "$year" "$month_num" "$((10#$day_num))"
  fi
  result=$(epoch "${ymd}T$clock")
  if [ -n "$result" ] && [ -z "$month" ] && ((result <= at)); then
    result=$((result+day))
  fi
  echo "${result:-$((at+length))}"
}

# Indexed arrays also work in macOS Bash 3.2.
scopes=() hit_times=() hit_until=() hit_types=() scope_count=0
scope_index() {
  local i
  for i in "${!scopes[@]}"; do
    if [ "${scopes[i]}" = "$1" ]; then printf '%s\n' "$i"; return; fi
  done
}
save_hit() {
  local stamp=$1 scope=$2 length=$3 explicit=$4 message=$5 at reset i type=limit
  at=$(epoch "$stamp")
  [ -n "$at" ] && ((at <= now)) || return 0
  reset=$(epoch "$explicit")
  if [ -z "$reset" ]; then reset=$(hit_reset "$message" "$at" "$length"); fi
  ((reset > now)) || return 0
  [ "$length" != "$week" ] || type='weekly limit'
  i=$(scope_index "$scope")
  if [ -z "$i" ]; then i=$scope_count; scope_count=$((scope_count+1)); fi
  if [ -z "${hit_until[i]:-}" ] || ((reset > hit_until[i])); then
    scopes[i]=$scope; hit_times[i]=$at; hit_until[i]=$reset; hit_types[i]=$type
  fi
}

codex_read="" claude_read=""
# Keep the parser's tabs and its '-' placeholders so spaces in a field stay in that field.
if [ "$want_codex" = 1 ]; then
  codex_home=${PARALLEL_DELIVERY_CODEX_HOME:-${CODEX_HOME:-$HOME/.codex}}
  # Still check recent files beyond the snapshot lookback for active limit hits.
  count=0
  while IFS= read -r file; do
    count=$((count+1))
    mode=errors
    if [ -z "$codex_read" ] && ((count <= 20)); then mode=codex; fi
    while IFS=$'\t' read -r record first second third fourth fifth; do
      case "$record" in
        reading) printf -v codex_read '%s\t%s\t%s\t%s\t%s' "$first" "$second" "$third" "$fourth" "$fifth" ;;
        hit) save_hit "$first" "$second" "$third" "$fourth" "$fifth" ;;
      esac
    done < <(read_json "$mode" "$file" 2>/dev/null)
  done < <(recent_files "$codex_home/sessions")
fi
if [ "$want_claude" = 1 ]; then
  projects=${PARALLEL_DELIVERY_CLAUDE_PROJECTS:-$HOME/.claude/projects}
  snapshot=${PARALLEL_DELIVERY_CLAUDE_USAGE_FILE:-$HOME/.agent-usage/claude.json}
  warning=""
  if [ -f "$snapshot" ]; then
    IFS=$'\t' read -r _ stamp short short_reset long long_reset < <(read_json snapshot "$snapshot" 2>/dev/null)
    printf -v claude_read '%s\t%s\t%s\t%s\t%s' "${stamp:--}" "${short:--}" "${short_reset:--}" "${long:--}" "${long_reset:--}"
    at=$(epoch "${stamp:--}")
    if [ -z "$at" ] || ((at > now || now-at >= five_hours)); then warning='Claude usage file is stale or unreadable'; fi
  else
    warning='Claude usage file is missing'
  fi
  while IFS= read -r file; do
    while IFS=$'\t' read -r record first second third fourth fifth; do
      [ "$record" != hit ] || save_hit "$first" "$second" "$third" "$fourth" "$fifth"
    done < <(read_json claude "$file" 2>/dev/null)
  # Only transcripts that mention a limit hit are parsed: the rest can be gigabytes.
  done < <(recent_files "$projects" "$five_hours" | tr '\n' '\0' | xargs -0 grep -l -F -i 'hit your' 2>/dev/null)
  if [ "$preflight" = 1 ] && [ -n "$warning" ]; then printf 'warning %s\n' "$warning"; fi
fi

# Each configured label gets a line. An active model hit also gets a line if its label is not configured.
configured=$(printf '%s\n' "${items[@]+"${items[@]}"}")
while IFS= read -r scope; do
  if [[ $scope = claude:* ]] && ! grep -qxF -- "$scope" <<<"$configured"; then items+=("$scope"); fi
done < <(printf '%s\n' "${scopes[@]+"${scopes[@]}"}" | sort)

window() {
  local used=$1 reset at=$3 length=$4
  [ "$used" != - ] && [ -n "$at" ] && ((at <= now)) || { echo '- -'; return; }
  reset=$(epoch "$2")
  if [ -n "$reset" ]; then
    if ((at < reset-length)); then echo '- -'; return; fi
    if ((reset <= now)); then echo '0 -'; return; fi
  elif ((now-at >= length)); then
    echo '- -'; return
  fi
  echo "$used ${reset:--}"
}
show_window() {
  if [ "$2" = - ]; then printf '%s unknown' "$1"; return; fi
  printf '%s %s%%' "$1" "$2"
  [ "$3" = - ] || printf ' (resets %s)' "$(format_epoch "$3")"
}
format_age() {
  local age=$((now-$1))
  if ((age >= day)); then printf '%dd' "$((age/day))"
  elif ((age >= hour)); then printf '%dh' "$((age/hour))"
  elif ((age >= 60)); then printf '%dm' "$((age/60))"
  else printf '%ds' "$age"; fi
}

for item in "${items[@]+"${items[@]}"}"; do
  tool=${item%%:*}
  case "$tool" in
    codex) reading=$codex_read ;;
    claude) reading=$claude_read ;;
    *) printf '%s unknown\n' "$item"; continue ;;
  esac
  IFS=$'\t' read -r stamp short short_reset long long_reset <<<"${reading:-$'-\t-\t-\t-\t-'}"
  at=$(epoch "$stamp")
  read -r short short_reset < <(window "$short" "$short_reset" "$at" "$five_hours")
  read -r long long_reset < <(window "$long" "$long_reset" "$at" "$week")
  i=$(scope_index "$item"); j=$(scope_index "$tool")
  if [ -n "$j" ] && { [ -z "$i" ] || ((hit_until[j] > hit_until[i])); }; then i=$j; fi
  status=unknown
  if [ -n "$i" ] || awk -v a="$short" -v b="$long" -v limit="$limit" 'BEGIN { exit !(a+0 >= limit || b+0 >= limit) }'; then status=over
  elif [ "$short" != - ] && [ "$long" != - ]; then status=ok; fi
  printf '%s %s  %s  %s' "$item" "$status" "$(show_window 5h "$short" "$short_reset")" "$(show_window week "$long" "$long_reset")"
  if [ -n "$i" ]; then
    printf '  %s hit until %s' "${hit_types[i]}" "$(format_epoch "${hit_until[i]}")"
    if [ -z "$at" ] || ((hit_times[i] > at)); then at=${hit_times[i]}; fi
  fi
  if [ -n "$at" ] && ((at <= now)); then printf '  as of %s ago' "$(format_age "$at")"; fi
  printf '\n'
done
exit 0
