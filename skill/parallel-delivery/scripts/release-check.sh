#!/usr/bin/env bash
# Before releasing working_branch into release_branch, list every pull request (or direct push) since the last
# release whose changed files match owner_review_paths in delivery.yml, and whether it carries owner_approved_label.
# Reads delivery.yml. Reads only: never merges, labels or comments. Needs git and gh.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: release-check.sh

Lists pull requests (and direct pushes) on working_branch since release_branch whose changed files match
owner_review_paths in delivery.yml, and shows whether each carries owner_approved_label (default owner-approved).
Reads only: never merges, labels or comments.

Exit codes: 0 nothing waits for owner approval (or no owner_review_paths configured),
            1 changes wait for owner approval, or an error happened.
EOF
}
die() { echo "$*" >&2; exit 1; }

for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; usage >&2; exit 1 ;;
  esac
done

root=$(git rev-parse --show-toplevel 2>/dev/null) || die "Not inside a git repository."
cfg="$root/delivery.yml"
[ -f "$cfg" ] || die "No delivery.yml at $root: fill it in first (delivery.example.yml)."
# delivery.yml without the byte order mark and carriage returns some Windows editors save: the mark would hide the key on
# the first line, and each value would end in a carriage return.
settings() { LC_ALL=C sed $'1s/^\xef\xbb\xbf//' "$cfg" | tr -d '\r'; }
# A value that is only a comment (key:   # note) is empty.
get() { settings | sed -n "s/^$1:[[:space:]]*//p" | sed 's/^#.*$//; s/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | head -1; }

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
wrong=$(misspelt working_branch release_branch owner_approved_label owner_review_paths)
[ -z "$wrong" ] || die "$wrong"

working=$(get working_branch); working=${working:-dev}
release=$(get release_branch); release=${release:-main}
label=$(get owner_approved_label); label=${label:-owner-approved}

owner_paths=()
in_paths=0
while IFS= read -r line || [ -n "$line" ]; do
  if [ "$in_paths" = 0 ]; then
    case "$line" in
      owner_review_paths:*)
        in_paths=1
        rest=${line#owner_review_paths:}
        rest=$(printf '%s' "$rest" | sed 's/^[[:space:]]*//; s/^#.*$//; s/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//')
        if [ -n "$rest" ] && [ "$rest" != "[]" ]; then
          rest=${rest#[}; rest=${rest%]}
          IFS=',' read -ra inline <<<"$rest"
          for item in "${inline[@]+"${inline[@]}"}"; do
            item=$(printf '%s' "$item" | sed "s/^[[:space:]]*//; s/[[:space:]]*$//; s/^[\"']//; s/[\"']$//")
            [ -z "$item" ] || owner_paths+=("$item")
          done
        fi
        ;;
    esac
  else
    case "$line" in
      ''|[[:space:]]*\#*|\#*) continue ;;
      -*|[[:space:]]*-*)
        item=${line#*-}
        item=$(printf '%s' "$item" | sed "s/^[[:space:]]*//; s/^#.*$//; s/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//; s/^[\"']//; s/[\"']$//")
        [ -z "$item" ] || owner_paths+=("$item")
        ;;
      [^[:space:]]*) break ;;
    esac
  fi
done < <(settings)

if [ "${#owner_paths[@]}" -eq 0 ]; then
  echo "No owner_review_paths configured in delivery.yml: nothing to check."
  exit 0
fi

pattern_to_regex() {
  local p=$1 out="^" i=0 len=${#1} ch
  while [ "$i" -lt "$len" ]; do
    ch=${p:$i:1}
    case "$ch" in
      '*') out="${out}[^/]*" ;;
      '\'|'.'|'['|']'|'+'|'?'|'('|')'|'|'|'^'|'$'|'{'|'}') out="${out}\\$ch" ;;
      *) out="${out}$ch" ;;
    esac
    i=$((i + 1))
  done
  printf '%s$' "$out"
}

owner_regexes=()
for entry in "${owner_paths[@]}"; do
  case "$entry" in
    */) owner_regexes+=("") ;;
    *) owner_regexes+=("$(pattern_to_regex "$entry")") ;;
  esac
done

match_files() {
  # Only matched files that still differ between release and working count (squash-merged releases leave old commits in release..working).
  local file i entry re matched="" n=${#owner_paths[@]}
  while IFS= read -r file; do
    [ -z "$file" ] && continue
    case "$diff_set" in *"$nl$file$nl"*) ;; *) continue ;; esac
    i=0
    while [ "$i" -lt "$n" ]; do
      entry=${owner_paths[$i]}
      re=${owner_regexes[$i]}
      if [ -z "$re" ]; then
        case "$file" in "$entry"*) matched="${matched:+$matched, }$file"; break ;; esac
      elif [[ "$file" =~ $re ]]; then
        matched="${matched:+$matched, }$file"; break
      fi
      i=$((i + 1))
    done
  done <<<"$1"
  printf '%s' "$matched"
}

git -C "$root" fetch -q origin || die "Could not fetch origin."
commits=$(git -C "$root" log --format=%H "origin/$release..origin/$working") ||
  die "Could not read commits for origin/$release..origin/$working."

if [ -z "$commits" ]; then
  echo "Nothing in the owner's areas waits for approval."
  exit 0
fi

diff_files=$(git -C "$root" -c core.quotepath=false diff --name-only --no-renames "origin/$release" "origin/$working" | tr -d '\r') ||
  die "Could not read diff for origin/$release origin/$working."
if [ -z "$diff_files" ]; then
  echo "Nothing in the owner's areas waits for approval."
  exit 0
fi
nl=$'\n'
diff_set="${nl}${diff_files}${nl}"

seen_prs=" "
results=()
unapproved=0

while IFS= read -r sha; do
  [ -z "$sha" ] && continue
  pr_lines=$(gh api "repos/{owner}/{repo}/commits/$sha/pulls?per_page=100" \
    --jq '.[] | select(.merged_at != null) | "\(.number)\u001f\(.base.ref // "")\u001f\([.labels[].name] | join("\u001e"))\u001f\(.title)"' | tr -d '\r') ||
    die "Could not look up pull request for commit $sha."

  found_pr=0
  if [ -n "$pr_lines" ]; then
    while IFS=$'\x1f' read -r pr_num base_ref labels_joined title; do
      [ -z "$pr_num" ] && continue
      if [ -n "$base_ref" ] && [ "$base_ref" != "$working" ]; then continue; fi
      found_pr=1
      case "$seen_prs" in *" $pr_num "*) continue ;; esac
      seen_prs="$seen_prs$pr_num "

      files=$(gh api --paginate "repos/{owner}/{repo}/pulls/$pr_num/files?per_page=100" \
        --jq '.[] | .filename, (.previous_filename // empty)' | tr -d '\r') ||
        die "Could not read files for #$pr_num."
      matched=$(match_files "$files")
      [ -z "$matched" ] && continue

      approved=0
      IFS=$'\x1e' read -ra pr_labels <<<"$labels_joined"
      for l in "${pr_labels[@]+"${pr_labels[@]}"}"; do
        if [ "$l" = "$label" ]; then approved=1; break; fi
      done
      if [ "$approved" = 1 ]; then
        results+=("#$pr_num $title [$label] ($matched)")
      else
        results+=("#$pr_num $title [not approved] ($matched)")
        unapproved=$((unapproved + 1))
      fi
    done <<<"$pr_lines"
  fi

  if [ "$found_pr" = 0 ]; then
    files=$(git -C "$root" -c core.quotepath=false diff-tree --no-commit-id --name-only --no-renames -r -m --first-parent --root "$sha" | tr -d '\r') ||
      die "Could not read files for commit $sha."
    matched=$(match_files "$files")
    if [ -n "$matched" ]; then
      short_sha=${sha:0:7}
      subject=$(git -C "$root" log -1 --format=%s "$sha")
      results+=("$short_sha $subject (direct push, no pull request) [not approved] ($matched)")
      unapproved=$((unapproved + 1))
    fi
  fi
done <<<"$commits"

for line in "${results[@]+"${results[@]}"}"; do
  printf '%s\n' "$line"
done

if [ "$unapproved" -eq 0 ]; then
  echo "Nothing in the owner's areas waits for approval."
  exit 0
fi
echo "Waiting for owner approval ($label): $unapproved change(s) in owner_review_paths."
exit 1
