export interface Named { image: string; where: string; amd64Only: boolean }
type Fetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>
export function imagesNamed(root: string): Named[]
export function platformsOf(image: string, fetch?: Fetch): Promise<string[]>
export function check(named: Named[], read?: (image: string) => Promise<string[]>): Promise<string[]>
