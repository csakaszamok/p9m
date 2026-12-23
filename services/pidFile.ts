/**
 * For a shell's script: waits up to a second until the file with its number is there. A terminal closed as it was
 * opened is told to end before its shell has written that; one whose file system is read-only never writes it.
 */
export const untilWritten = (file: string): string => `n=0; while [ ! -s ${file} ] && [ $n -lt 10 ]; do sleep 0.1 2>/dev/null || { sleep 1; n=10; }; n=$((n+1)); done`
