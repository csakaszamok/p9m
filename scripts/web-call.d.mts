export function WEB_SOCKET(): string
export function LOGIN_SOCKET(): string
export class NoProof extends Error {}
export function scriptProof(o?: { socket?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<string>
export function web(method: string, url: string, body?: unknown, o?: { socket?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<{ status: number; json: Record<string, unknown> }>
