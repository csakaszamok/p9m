export interface Blamed { count: number; at: number }
export const STILL_MS: number
export const MEMORY_MAX: number
export function readBlamed(file: string): Record<string, Blamed>
export function blamedUntil(b: Blamed): number
export function blame(file: string, name: string, now?: number): void
export function forgive(file: string, name: string): void
export function startWatchdog(o: { file: string; stillMs?: number; memoryMax?: number; tick?: () => void }): { turn(name: string | null): void; most(name: string | null, bytes?: number): void; sent(text: string): void; stop(): Promise<void> }
