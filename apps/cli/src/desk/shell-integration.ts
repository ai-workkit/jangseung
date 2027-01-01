/**
 * 셸 칸을 띄울 때 셸 통합(OSC 133)을 넣는다. 사용자의 rc 파일(.zshrc·.bashrc 등)은 읽기만 하고 고치지 않고, 사용자 설정을 덮어쓰지 않는다.
 * 파일은 셸마다 임시 폴더에 만들고(권한 0700) 셸이 끝나면 지운다.
 *
 * zsh: ZDOTDIR을 임시 폴더로 바꿔 띄우면 zsh가 거기의 .zshenv를 먼저 읽는다. 그 파일은 곧바로 ZDOTDIR을 사용자의 값으로 되돌리고
 *      사용자의 .zshenv를 읽은 뒤 후크를 건다(이후의 .zprofile·.zshrc는 사용자 폴더에서 평소처럼 읽힌다. /etc/zshrc 같은 시스템 파일이 ZDOTDIR을 보고 만드는 경로도 그대로다).
 * bash: `bash -l` 그대로 띄우되 환경 변수 PROMPT_COMMAND에 "임시 파일을 읽어라"를 넣는다. 사용자의 프로필·rc를 다 읽은 뒤 첫 프롬프트 직전에 불려
 *      자기 자리를 후크로 바꾼다. 사용자가 PROMPT_COMMAND를 통째로 덮어썼으면 불리지 않아 통합이 없는 셸이 된다(exec는 거절한다).
 *      PS0(출력 시작 표지)이 bash 4.4부터라 그보다 낮은 bash(macOS의 /bin/bash 3.2)는 통합을 켜지 않는다.
 * 그 밖의 셸(fish·sh·nu 등)은 통합 없이 이전처럼 `-l`로 띄운다.
 *
 * 표지에는 셸마다 정한 무작위 표식(aid)을 싣는다. 표식은 셸 안의 비수출 변수에만 두고 환경 변수는 읽자마자 지워, 이후 띄우는 프로그램의 환경에 남지 않는다.
 * `claude`: 인자 없이 치면 desk에 어떻게 켤지 묻는 함수를 둔다(ADR-379). 물음은 표식이 든 표지로 가고, 답은 이 임시 폴더에
 * 무작위 번호가 든 이름의 파일로 온다. 인자가 있거나, 입출력이 터미널이 아니거나, 표지를 믿을 수 없는 셸이면 평소의 claude다.
 * 사용자가 claude를 함수로 정의해 두었으면 덮지 않는다. 별칭이면 그 별칭을 평소의 claude로 쓴다.
 * 후크가 어긋나면(우리 후크가 맨 앞에서 불리지 않음, precmd 함수가 있음 등) 표지를 내지 않는다 — exec는 모르는 상태를 거절한다.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAX_CWD_HEX } from './osc133';

export type IntegrationKind = 'zsh' | 'bash' | 'none';

export interface ShellPlan {
  kind: IntegrationKind;
  file: string;
  args: string[];
  env: Record<string, string>;
  /** 표지에 실린 표식. 통합이 없으면 undefined */
  nonce?: string;
  /** claude 물음에 답한다. plain은 평소의 claude를 켜게 하고, refuse는 까닭만 보이고 프롬프트로 돌려보낸다 */
  answer?(q: string, kind: 'plain' | 'refuse', text: string): void;
  /** 임시 파일을 지운다(여러 번 불려도 된다) */
  cleanup(): void;
}

const PREFIX = 'jangseung-shell-';

/** zsh와 bash가 같이 쓰는 claude 함수. 첫 프롬프트 직전에 __jgs_wrap이 사용자의 별칭을 거두고 건다 */
const CLAUDE = `
  __jgs_plain() {
    if [[ -n $__jgs_alias ]]; then
      # 별칭이 다시 claude를 부르면 진짜 CLI로 간다
      local __jgs_in=1
      eval "$__jgs_alias \\"\\$@\\""
    else
      command claude "$@"
    fi
  }
  __jgs_claude() {
    if [[ -n \${__jgs_in-} ]]; then command claude "$@"; return; fi
    if (( $# )) || [[ ! -t 0 || ! -t 1 ]]; then __jgs_plain "$@"; return; fi
    if [[ -z $__jgs_ok ]]; then printf '%s\\n' '셸 설정 때문에 desk에 묻지 못해 검사 없이 켭니다' >&2; __jgs_plain; return; fi
    local __q __w __f __k __m __t=0
    __q=$(command od -An -v -N12 -tx1 /dev/urandom | command tr -d ' \\n')
    __w=$(printf '%s' "$PWD" | command od -An -v -tx1 | command tr -d ' \\n')
    if (( \${#__w} > ${MAX_CWD_HEX} )); then printf '%s\\n' '폴더 경로가 너무 길어 세션을 열지 못합니다. 검사 없이 켜려면 command claude' >&2; return 1; fi
    __f=$__jgs_dir/answer-$__q
    printf '\\e]133;claude;%s;%s;%s;aid=%s\\a' "$__q" "$(__jgs_jobs)" "$__w" "$__jgs_aid"
    while [[ ! -e $__f ]]; do
      command sleep 0.1 || return 130
      (( __t += 1 ))
      if (( __t > 3000 )); then printf '%s\\n' 'desk가 답하지 않아 켜지 않았습니다. 검사 없이 켜려면 command claude' >&2; return 1; fi
    done
    { IFS= read -r __k; IFS= read -r __m; } < "$__f"
    command rm -f -- "$__f"
    if [[ $__k == plain ]]; then
      printf '%s\\n' "$__m"
      __jgs_plain
    else
      printf '%s\\n' "$__m" >&2
      return 1
    fi
  }
`;

const ZSH_ENV = `# jangseung 셸 통합(zsh): 사용자 파일은 고치지 않는다
typeset -g __jgs_dir=$ZDOTDIR
if [[ -n \${JANGSEUNG_USER_ZDOTDIR-} ]]; then ZDOTDIR=$JANGSEUNG_USER_ZDOTDIR; else unset ZDOTDIR; fi
unset JANGSEUNG_USER_ZDOTDIR
typeset -g __jgs_aid=$JANGSEUNG_AID
unset JANGSEUNG_AID
[[ -r \${ZDOTDIR:-$HOME}/.zshenv ]] && source \${ZDOTDIR:-$HOME}/.zshenv
if [[ -o interactive && -n $__jgs_aid ]]; then
  typeset -g __jgs_ran=
  typeset -g __jgs_ok=
  __jgs_eolset=
  __jgs_eolv=
  __jgs_eolactive=
  __jgs_precmd() {
    local __e=$?
    # preexec가 바꿔 둔 PROMPT_EOL_MARK를 원래대로 돌린다
    if [[ -n $__jgs_eolactive ]]; then
      if [[ -n $__jgs_eolset ]]; then PROMPT_EOL_MARK=$__jgs_eolv; else unset PROMPT_EOL_MARK; fi
      __jgs_eolactive=
    fi
    # zsh는 precmd_functions의 함수마다 $?를 되돌려 놓으므로 앞에 다른 함수가 있어도 된다(powerlevel10k는 늘 자기 것을 맨 앞에 둔다).
    # precmd 함수를 따로 둔 셸에서는 표지를 내지 않는다
    if [[ -n \${functions[precmd]-} ]]; then __jgs_ran=; __jgs_ok=; return $__e; fi
    __jgs_ok=1
    if [[ -n $__jgs_ran ]]; then printf '\\e]133;D;%s;aid=%s\\a' "$__e" "$__jgs_aid"; fi
    __jgs_ran=
    printf '\\e]133;A;aid=%s\\a' "$__jgs_aid"
    return $__e
  }
  __jgs_preexec() {
    __jgs_ran=1
    printf '\\e]133;C;aid=%s\\a' "$__jgs_aid"
    # zsh는 명령이 끝나면 프롬프트 줄을 맞추려고 "%"와 공백을 찍는다(PROMPT_SP). 그것이 출력에 섞이지 않게 그 앞에 출력 끝 표지(E)를 끼운다.
    # PROMPT_EOL_MARK는 이 명령이 도는 동안만 바꾸고 첫 precmd에서 돌려놓는다
    if (( \${+PROMPT_EOL_MARK} )); then __jgs_eolset=1; __jgs_eolv=$PROMPT_EOL_MARK; else __jgs_eolset=; __jgs_eolv='%B%S%#%s%b'; fi
    __jgs_eolactive=1
    PROMPT_EOL_MARK=$'%{\\e]133;E;aid='$__jgs_aid$'\\a%}'$__jgs_eolv
  }
  # 입력 시작(B)은 프롬프트 끝에 붙인다. 끝 표지(D)를 믿을 수 없는 프롬프트에서는 B도 붙이지 않는다(그러면 exec는 "프롬프트가 아님"으로 거절한다)
  __jgs_ps1() {
    local __b=$'%{\\e]133;B;aid='$__jgs_aid$'\\a%}'
    if [[ -n $__jgs_ok ]]; then
      [[ $PS1 == *"$__b" ]] || PS1+=$__b
    else
      PS1=\${PS1//"$__b"/}
    fi
  }
  # 프롬프트를 마지막에 다시 만드는 테마(powerlevel10k)는 PS1에 붙인 B를 지운다. 그때는 입력이 시작될 때 직접 낸다
  __jgs_line_init() {
    [[ -z $__jgs_ok || $PS1 == *"133;B;aid=$__jgs_aid"* ]] || printf '\\e]133;B;aid=%s\\a' "$__jgs_aid"
  }
${CLAUDE}
  # 명령 치환 안에서도 바깥 셸의 작업을 본다
  __jgs_jobs() { printf '%s' \${#jobstates}; }
  __jgs_wrap() {
    (( \${+functions[claude]} )) && return 0
    typeset -g __jgs_alias=\${aliases[claude]-}
    unalias claude 2>/dev/null
    eval 'claude() { __jgs_claude "$@"; }'
  }
  # 사용자의 .zshrc가 다 읽힌 뒤 첫 프롬프트 직전에 후크를 건다
  __jgs_boot() {
    __jgs_wrap
    precmd_functions=(__jgs_precmd \${precmd_functions:#__jgs_boot} __jgs_ps1)
    preexec_functions=(\${preexec_functions:#__jgs_preexec} __jgs_preexec)
    autoload -Uz add-zle-hook-widget && add-zle-hook-widget line-init __jgs_line_init
    __jgs_precmd
    __jgs_ps1
  }
  precmd_functions=(__jgs_boot $precmd_functions)
fi
`;

const BASH_HOOK = `# jangseung 셸 통합(bash): 첫 프롬프트 직전에 PROMPT_COMMAND 맨 앞에서 읽힌다
__jgs_aid=$JANGSEUNG_AID
unset JANGSEUNG_AID
export -n PROMPT_COMMAND
__jgs_snip=". '\${BASH_SOURCE[0]}'"
if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )) && [[ -n $__jgs_aid && $PROMPT_COMMAND == "$__jgs_snip"* ]]; then
  __jgs_first=1
  __jgs_ok=
  __jgs_pre() {
    local e=$?
    # 우리 후크가 맨 앞이 아니면 $?가 이미 달라졌을 수 있다: 표지를 내지 않는다
    if [[ $PROMPT_COMMAND != __jgs_pre* ]]; then __jgs_ok=; return $e; fi
    __jgs_ok=1
    if [[ -z $__jgs_first ]]; then printf '\\e]133;D;%s;aid=%s\\a' "$e" "$__jgs_aid"; fi
    __jgs_first=
    printf '\\e]133;A;aid=%s\\a' "$__jgs_aid"
    return $e
  }
  __jgs_post() {
    local e=$?
    local b=$'\\\\[\\e]133;B;aid='$__jgs_aid$'\\a\\\\]'
    if [[ -n $__jgs_ok ]]; then
      [[ $PS1 == *"$b" ]] || PS1+=$b
    else
      PS1=\${PS1//"$b"/}
    fi
    return $e
  }
${CLAUDE}
  __jgs_jobs() { jobs -p | command wc -l | command tr -d ' '; }
  __jgs_dir=\${BASH_SOURCE[0]%/*}
  __jgs_alias=
  if ! declare -F claude >/dev/null; then
    __jgs_alias=\${BASH_ALIASES[claude]-}
    unalias claude 2>/dev/null
    eval 'claude() { __jgs_claude "$@"; }'
  fi
  PS0+=$'\\e]133;C;aid='$__jgs_aid$'\\a'
  PROMPT_COMMAND="__jgs_pre\${PROMPT_COMMAND#"$__jgs_snip"};__jgs_post"
  __jgs_pre
  __jgs_post
else
  PROMPT_COMMAND="\${PROMPT_COMMAND#"$__jgs_snip"}"
  PROMPT_COMMAND="\${PROMPT_COMMAND#;}"
  unset __jgs_aid
fi
unset __jgs_snip
`;

/** 셸 칸으로 띄울 셸과 인자·환경을 정한다. 셸 통합을 넣을 수 있으면 임시 파일을 만든다 */
export function planShell(shell: string, env: Record<string, string>, options: { tmpRoot?: string; nonce?: string } = {}): ShellPlan {
  const base = path.basename(shell);
  const none: ShellPlan = { kind: 'none', file: shell, args: ['-l'], env, cleanup: () => {} };
  if (base !== 'zsh' && base !== 'bash') return none;
  if (!path.isAbsolute(shell)) return none;
  const nonce = options.nonce ?? randomBytes(16).toString('hex');
  let dir: string;
  try {
    dir = mkdtempSync(path.join(options.tmpRoot ?? tmpdir(), PREFIX)); // 권한 0700
  } catch {
    return none;
  }
  const cleanup = (): void => {
    // 우리가 만든 임시 폴더(고유한 이름, 우리 접두사)만 지운다
    if (path.basename(dir).startsWith(PREFIX) && path.dirname(dir) === (options.tmpRoot ?? tmpdir())) rmSync(dir, { recursive: true, force: true });
  };
  const answer: ShellPlan['answer'] = (q, kind, text) => {
    // 셸이 쓰다 만 답을 읽지 않게 다 쓴 뒤 이름을 바꾼다. 번호는 해석기가 16진 24자로 확인했다
    const file = path.join(dir, `answer-${q}`);
    writeFileSync(`${file}.tmp`, `${kind}\n${text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(`${file}.tmp`, file);
  };
  try {
    if (base === 'zsh') {
      writeFileSync(path.join(dir, '.zshenv'), ZSH_ENV, { mode: 0o600 });
      return { kind: 'zsh', file: shell, args: ['-l'], env: { ...env, ZDOTDIR: dir, JANGSEUNG_USER_ZDOTDIR: env.ZDOTDIR ?? '', JANGSEUNG_AID: nonce }, nonce, answer, cleanup };
    }
    const hook = path.join(dir, 'hook.bash');
    writeFileSync(hook, BASH_HOOK, { mode: 0o600 });
    const snippet = `. '${hook}'`;
    return { kind: 'bash', file: shell, args: ['-l'], env: { ...env, PROMPT_COMMAND: env.PROMPT_COMMAND ? `${snippet};${env.PROMPT_COMMAND}` : snippet, JANGSEUNG_AID: nonce }, nonce, answer, cleanup };
  } catch {
    cleanup();
    return none;
  }
}
