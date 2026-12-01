# Sourced by tools/regress/run.sh and tools/perf/run.sh. dayDeps DAY...: prints the other day folders those days load
# from (their "../N/" references, followed recursively), e.g. 14 imports ../3/shapeAsset.js. Needs REPO.
dayDeps() {
  local todo=("$@") seen=" $* " d n
  while [ ${#todo[@]} -gt 0 ]; do
    d=${todo[0]}
    todo=("${todo[@]:1}")
    for n in $(grep -rhoE '\.\./[0-9]+/' "$REPO/$d" --include='*.js' --include='*.html' 2>/dev/null | grep -oE '[0-9]+' | sort -u); do
      case "$seen" in
        *" $n "*) ;;
        *)
          seen="$seen$n "
          todo+=("$n")
          echo "$n"
          ;;
      esac
    done
  done
}

# existingAt REF PATH...: the paths that exist at REF (a day or dependency added since isn't there to archive).
existingAt() {
  local ref=$1 p
  shift
  for p in "$@"; do git -C "$REPO" cat-file -e "$ref:$p" 2>/dev/null && echo "$p"; done
  return 0
}
