/**
 * What p9m-gateway may ask of the login service, on a socket of its own: whether a certificate counts now, of a visitor to
 * a sandbox's TCP or SSH address while nobody gets in without one, or to its Docker. It does not either when its owner may
 * not sign in here any more. certificate: base64 of its DER.
 */
export interface ForGateway {
  counts: { in: { certificate: string }; out: boolean }
  /** For the executor: whose it is, signed (seal.ts, DockerPass); null when it does not count, or opens no Docker. to: the gateway's own key */
  pass: { in: { certificate: string; to: string }; out: string | null }
}

export interface ForGatewayApi {
  call<K extends keyof ForGateway>(op: K, args: ForGateway[K]['in']): Promise<ForGateway[K]['out']>
}
