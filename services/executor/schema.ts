import { SANDBOX_NAME } from '../sandboxPaths'

/**
 * Checks of what crosses the executor's socket, without a package: each says whether a value has the shape an operation
 * takes, or the first rule it breaks. A rule names where and what, never the value (it may be anything).
 */

export type Result<T> = { ok: true; value: T } | { ok: false; rule: string }
export type Check<T> = (v: unknown, at: string) => Result<T>

const ok = <T>(value: T): Result<T> => ({ ok: true, value })
const no = (rule: string): Result<never> => ({ ok: false, rule })

/** No control characters (a NUL, a newline in a header or a path) unless the pattern says otherwise */
const PLAIN = /^[^\u0000-\u001f\u007f]*$/

export function str(re: RegExp = PLAIN, max = 1000): Check<string> {
  return (v, at) => typeof v !== 'string' ? no(`${at}: not a string`)
    : v.length > max ? no(`${at}: longer than ${max}`)
      : !re.test(v) ? no(`${at}: not of its form`) : ok(v)
}

/** A whole number from min to max */
export function int(min: number, max: number): Check<number> {
  return (v, at) => typeof v !== 'number' || !Number.isSafeInteger(v) ? no(`${at}: not a whole number`)
    : v < min || v > max ? no(`${at}: not from ${min} to ${max}`) : ok(v)
}

/** A finite number from min to max */
export function num(min: number, max: number): Check<number> {
  return (v, at) => typeof v !== 'number' || !Number.isFinite(v) ? no(`${at}: not a number`)
    : v < min || v > max ? no(`${at}: not from ${min} to ${max}`) : ok(v)
}

export const bool: Check<boolean> = (v, at) => typeof v === 'boolean' ? ok(v) : no(`${at}: not true or false`)

export function oneOf<const T extends readonly (string | number | boolean)[]>(...values: T): Check<T[number]> {
  return (v, at) => (values as readonly unknown[]).includes(v) ? ok(v as T[number]) : no(`${at}: not one of what it may be`)
}

export function nullable<T>(c: Check<T>): Check<T | null> {
  return (v, at) => v === null ? ok(null) : c(v, at)
}

export function arrayOf<T>(c: Check<T>, max: number): Check<T[]> {
  return (v, at) => {
    if (!Array.isArray(v)) return no(`${at}: not a list`)
    if (v.length > max) return no(`${at}: more than ${max}`)
    const out: T[] = []
    for (let i = 0; i < v.length; i++) {
      const r = c(v[i], `${at}[${i}]`)
      if (!r.ok) return r
      out.push(r.value)
    }
    return ok(out)
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)

/** Exactly these keys: those not in optional must be there, any other key is refused */
export function object<T extends Record<string, unknown>>(shape: { [K in keyof T]: Check<T[K]> }, o: { optional?: Array<keyof T> } = {}): Check<T> {
  const optional = new Set<keyof T>(o.optional ?? [])
  return (v, at) => {
    if (!isPlainObject(v)) return no(`${at}: not an object`)
    for (const key of Object.keys(v)) if (!Object.hasOwn(shape, key)) return no(`${at}: an unknown key`)
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(shape) as Array<keyof T & string>) {
      if (!Object.hasOwn(v, key) || v[key] === undefined) {
        if (optional.has(key)) continue
        return no(`${at}.${key}: missing`)
      }
      const r = shape[key](v[key], `${at}.${key}`)
      if (!r.ok) return r
      out[key] = r.value
    }
    return ok(out as T)
  }
}

/** Exactly one of these keys (a union told apart by its key) */
export function oneKeyOf<T>(shape: Record<string, Check<unknown>>): Check<T> {
  return (v, at) => {
    if (!isPlainObject(v)) return no(`${at}: not an object`)
    const keys = Object.keys(v)
    if (keys.length !== 1) return no(`${at}: not exactly one of its keys`)
    const [key] = keys
    if (!Object.hasOwn(shape, key)) return no(`${at}: an unknown key`)
    const r = shape[key](v[key], `${at}.${key}`)
    return r.ok ? ok({ [key]: r.value } as T) : r
  }
}

/** A union told apart by one key's value */
export function tagged<T>(tag: string, shapes: Record<string, Check<unknown>>): Check<T> {
  return (v, at) => {
    if (!isPlainObject(v)) return no(`${at}: not an object`)
    const kind = v[tag]
    if (typeof kind !== 'string' || !Object.hasOwn(shapes, kind)) return no(`${at}.${tag}: not one of what it may be`)
    return shapes[kind](v, at) as Result<T>
  }
}

/** Keys of a form, each value checked: at most max of them */
export function record<T>(key: RegExp, value: Check<T>, max: number): Check<Record<string, T>> {
  return (v, at) => {
    if (!isPlainObject(v)) return no(`${at}: not an object`)
    const keys = Object.keys(v)
    if (keys.length > max) return no(`${at}: more than ${max} keys`)
    const out: Record<string, T> = {}
    for (const k of keys) {
      if (k.length > 200 || !key.test(k)) return no(`${at}: a key not of its form`)
      // Its key is the caller's text: not in a rule
      const r = value(v[k], `${at}.<key>`)
      if (!r.ok) return r
      out[k] = r.value
    }
    return ok(out)
  }
}

/**
 * Any JSON object up to maxBytes, for a body the operation checks itself where it is carried out (an outgoing rule's
 * change): only its size and that it is plain data
 */
export function jsonObject(maxBytes: number): Check<Record<string, unknown>> {
  return (v, at) => {
    if (!isPlainObject(v)) return no(`${at}: not an object`)
    let text: string
    try { text = JSON.stringify(v) } catch { return no(`${at}: not plain data`) }
    return Buffer.byteLength(text) > maxBytes ? no(`${at}: larger than ${maxBytes} bytes`) : ok(JSON.parse(text) as Record<string, unknown>)
  }
}

/** Any JSON object or array up to maxBytes (plain data only), for what is only stored as it is */
export function jsonData(maxBytes: number): Check<unknown> {
  return (v, at) => {
    if (!isPlainObject(v) && !Array.isArray(v)) return no(`${at}: not an object or a list`)
    let text: string
    try { text = JSON.stringify(v) } catch { return no(`${at}: not plain data`) }
    return Buffer.byteLength(text) > maxBytes ? no(`${at}: larger than ${maxBytes} bytes`) : ok(JSON.parse(text) as unknown)
  }
}

/** A sandbox's full name */
export const name = str(SANDBOX_NAME, 71)
