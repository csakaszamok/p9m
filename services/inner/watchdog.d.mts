export interface Blamed { count: number; at: number }
export const STILL_MS: number
export const MEMORY_MAX: number
export function readBlamed(file: string): Record<string, Blamed>
export function blamedUntil(b: Blamed): number
export function blame(file: string, name: string, now?: number): void
export function startWatchdog(o: { file: string; stillMs?: number; memoryMax?: number }): { turn(name: string | null): void; stop(): Promise<void> }
