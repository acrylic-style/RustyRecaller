const hooks = [
  "__rusty_recaller_preexec() {",
  "  unset __rusty_recaller_command __rusty_recaller_started",
  "  [[ -n ${RUSTY_RECALLER_SOCKET:-} || -S \"${XDG_RUNTIME_DIR:-/run/user/$UID}/rusty-recaller/control\" ]] || return 0",
  "  local line=$1 name rest seconds micros",
  "  # Accept simple foreground commands only. Never evaluate the command line.",
  "  case \"$line\" in",
  "    ''|*[!a-zA-Z0-9_./+=,@%:\\ -]*) return 0 ;;",
  "  esac",
  "  IFS=' ' read -r name rest <<< \"$line\"",
  "  case \"$name\" in",
  "    ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9._+-]*|exit|logout|exec|rusty-recaller|rusty-recaller-linux-*) return 0 ;;",
  "  esac",
  "  (( ${#name} <= 64 )) || return 0",
  "  local now=$EPOCHREALTIME",
  "  seconds=${now%.*}",
  "  micros=${now#*.}000000",
  "  __rusty_recaller_started=$(( seconds * 1000 + 10#${micros:0:3} ))",
  "  __rusty_recaller_command=$name",
  "}",
  "",
  "__rusty_recaller_precmd() {",
  "  local exit_code=$? now=$EPOCHREALTIME seconds micros ended",
  "  [[ -n ${__rusty_recaller_command:-} ]] || return 0",
  "  seconds=${now%.*}",
  "  micros=${now#*.}000000",
  "  ended=$(( seconds * 1000 + 10#${micros:0:3} ))",
  "  if [[ -n ${RUSTY_RECALLER_SCRIPT:-} ]]; then",
  "    \"$RUSTY_RECALLER_EXEC\" \"$RUSTY_RECALLER_SCRIPT\" record \"$__rusty_recaller_command\" \"$__rusty_recaller_started\" \"$ended\" \"$exit_code\" >/dev/null 2>&1 || :",
  "  elif [[ -n ${RUSTY_RECALLER_EXEC:-} ]]; then",
  "    \"$RUSTY_RECALLER_EXEC\" record \"$__rusty_recaller_command\" \"$__rusty_recaller_started\" \"$ended\" \"$exit_code\" >/dev/null 2>&1 || :",
  "  else",
  "    command rusty-recaller record \"$__rusty_recaller_command\" \"$__rusty_recaller_started\" \"$ended\" \"$exit_code\" >/dev/null 2>&1 || :",
  "  fi",
  "  unset __rusty_recaller_command __rusty_recaller_started",
  "}",
].join('\n')

export function shellHooks(shell) {
  const guard = '\n[[ ${__rusty_recaller_hooks:-} == 1 ]] && return 0\n'
  if (shell === 'bash') return guard + '\n[[ ${BASH_VERSINFO[0]} -ge 5 ]] && declare -F __bp_install >/dev/null 2>&1 || { echo "RustyRecaller requires Bash 5+ and bash-preexec." >&2; return 0; }\n' + hooks + '\npreexec_functions+=(__rusty_recaller_preexec)\nprecmd_functions+=(__rusty_recaller_precmd)\n__rusty_recaller_hooks=1\n'
  if (shell === 'zsh') return guard + '\nzmodload zsh/datetime || return 0\nautoload -Uz add-zsh-hook\n' + hooks + '\nadd-zsh-hook preexec __rusty_recaller_preexec\nadd-zsh-hook precmd __rusty_recaller_precmd\n__rusty_recaller_hooks=1\n'
  throw new Error('Usage: hooks <bash|zsh>')
}
