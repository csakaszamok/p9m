/**
 * What p9m-gateway may ask of the login service, on a socket of its own: whether a certificate counts now, of a visitor to
 * a sandbox's TCP or SSH address while nobody gets in without one. It is not told whose it is, nor what else there is.
 * certificate: base64 of its DER.
 */
export interface ForGateway {
  counts: { in: { certificate: string }; out: boolean }
}

export interface ForGatewayApi {
  call<K extends keyof ForGateway>(op: K, args: ForGateway[K]['in']): Promise<ForGateway[K]['out']>
}
