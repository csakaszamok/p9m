/**
 * For a shell's script: waits up to a second until the file with its number is there. A terminal closed as it was
 * opened is told to end before its shell has written that; one whose file system is read-only never writes it.
 */
export const untilWritten = (file: string): string => `n=0; while [ ! -s ${file} ] && [ $n -lt 10 ]; do sleep 0.1 2>/dev/null || { sleep 1; n=10; }; n=$((n+1)); done`

/** A shell function: <name> <pid> says a field of /proc/<pid>/stat, counted after the program's name. A container may have neither sed nor cut */
export const statField = (name: string, field: number): string => `${name}() { l=; { read -r l < "/proc/$1/stat"; } 2>/dev/null; l=\${l##*') '}; set -- $l; echo "\${${field}}"; }`

/**
 * HUP for a shell of a closed terminal, whose number is in $p: its group, itself, and the program in the terminal's
 * foreground, which has a group of its own. On Linux the kernel does that last one when the shell ends; gVisor's does
 * not, and only bash passes the signal on by itself. dash takes a group only after -s HUP --. After FRONT
 */
export const FRONT = statField('front', 6)
export const HUP_SHELL = `g=$(front "$p"); kill -s HUP -- "-$p" || kill -HUP "-$p"; kill -HUP "$p"; case "$g" in ''|*[!0-9]*|0|1|"$p") ;; *) kill -s HUP -- "-$g" || kill -HUP "-$g" ;; esac`
