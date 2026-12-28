// First, before any other module runs: an old docker-compose.yml stops the web here
import "./services/executor/required";
import "./services/login/required";
import { appsDomain } from "./services/domains";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { startAudit } from "./services/audit";
// The web forwards every audit event to AUDIT_SYSLOG (the executor has no network)
import "./services/audit/forward";
import { startDeepSleepScheduler } from "./services/deepSleep";
import { startAccessRefresher } from "./services/appAccess/traefik";
import { internalOnly, internalListenAddress, INTERNAL_NETWORK, INTERNAL_PORT } from "./services/appAccess/internal";
import { errorPage, ERROR_PAGE_PATH } from "./services/errorPage";
import { startSessionWatch } from "./services/sessionWatch";
import { startKeyWatch } from "./services/sandboxKeys";
import { startLockWatch } from "./services/lockWatch";
import { startExecutorEvents } from "./services/executorEvents";
import { startTrafficKeepAlive } from "./services/trafficKeepAlive";
import { requestPath } from "./services/requestPath";
import { listRuntimes } from "./services/runtimeLoader";
import { insecureConfigWarnings, hostMountWarnings, auditWarnings, egressWarnings, egressSettingsWarnings, egressNetMovedWarnings } from "./services/configWarnings";
import { egressActive, gatewayAddresses } from "./services/egress/gateways";
import { expireEntries } from "./services/egress/actions";
import { pingSyncAll } from "./services/egress/ping";
import { startEgressServer, announceToExecutor } from "./services/egress/server";
import { flushSeen } from "./services/egress/seen";
import { syncTlsConfig } from "./services/tlsConfig";
import { callingSandbox } from "./services/callingSandbox";
import { certificatesAsked, strictNow, watchConsoleTls } from "./services/consoleTls";
import { insideRefusal, isPage, takeInside } from "./services/insideDoor";
import { raiseConnectTimeout } from "./services/outboundNet";
import { startTcpGateway } from "./services/tcpGateway";
import { resolveTcpHost, sshSandboxOf, resolveDockerHost } from "./services/tcpRoutes";
import { findSandboxDirByHost, primeSablierSession } from "./services/wake";
import { tcpTlsCredentials } from "./services/tcpCert";
import { stat, readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { readBody } from "./services/http";
import { bodyLimit } from "./services/bodyLimit";
import { attachTerminals } from "./services/terminalServer";
import { clientAddress, startTraefikWatch, takeCertificate, fromTraefik } from "./services/clientAddress";
import { askedWith, takeProof, withLogin } from "./services/login/context";
import { initLogin } from "./services/login/index";
import { answerWith, goneSignal } from "./services/webAnswer";
import { repoInfo, p9mVersion } from "./services/repoInfo";
import { isHubHost } from "./services/hub/config";
import { handleHub } from "./services/hub/router";
import { swaggerPage } from "./services/ui/swaggerPage";
import { mcpCaller, refusingNames, mcpToolsFor } from "./services/mcp";
import { runWithAuditContext } from "./services/audit/context";
import { CLIENT_IP_HEADER, requestAddress } from "./services/clientIp";
// From the base image (ghcr.io/csakaszamok/rododentron): the API routes as MCP tools
import { createMcpHandler } from "./mcp-core";
import { resumeScans } from "./services/registryScans";
import { notifySecret } from "./services/notifySecret";
import { resourceDefaults } from "./services/resources";
import { subnetPool } from "./services/subnetPool";
import { startScriptSocket } from "./services/scriptSocket";
import { certsUnreadable, unusable } from "./services/webData";
import { ownerOfSandbox, sandboxesDir } from "./services/sandboxPaths";
import { initExecutor, executor } from "./services/executor/index";
import { startExecutorDrain } from "./services/executor/drain";
import { CARRY_SOCKET, startInnerCarrier } from "./services/innerCarrier";

// The executor: the p9m-executor container's socket. Asked before anything else: a call made meanwhile waits for it.
// No answer for two minutes: exit, the container restarts.
const executorFound = initExecutor().catch(err => { console.error("[executor]", err instanceof Error ? err.message : err); process.exit(1); });
// p9m-inner's connections to the sandboxes' Docker, carried for it (it has no network): it waits for the socket itself
const innerCarrier = startInnerCarrier({ socketPath: CARRY_SOCKET(), known: name => ownerOfSandbox(name) !== null });
// The login service: the p9m-login container's. Not waited for, and no reason to stop
void initLogin();

// Supports both old-style handler.ts (handle(req,res)) and
// new-style METHOD.ts (default(req: Request): Promise<Response>)

type OldHandlerModule = {
  handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  openapi?: Record<string, unknown>;
};

type NewHandlerModule = {
  default: (req: Request) => Promise<Response>;
  openapi?: Record<string, unknown>;
};

type HandlerModule = OldHandlerModule | NewHandlerModule;

// --- Dinamikus handler betöltés mtime-alapú cache-sel ---

const cache = new Map<string, { mtime: number; mod: HandlerModule }>();

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

async function loadHandler(routePath: string, method: string): Promise<HandlerModule | null> {
  // Never a module outside routes/ (a path with .. in it)
  const root = resolve(process.cwd(), "routes");
  const base = resolve(root, routePath);
  if (base !== root && !base.startsWith(root + sep)) return null;

  // Try method-based file first (GET.ts, POST.ts, etc.): only a known method names a file; any other method
  // goes to handler.ts
  const known = HTTP_METHODS.find(m => m === method.toUpperCase());
  const methodFile = known ? join(base, `${known}.ts`) : null;
  let stats = null;
  if (methodFile) { try { stats = await stat(methodFile); } catch { stats = null; } }

  if (stats && methodFile) {
    const mtime = stats.mtimeMs;
    const cached = cache.get(methodFile);
    if (cached?.mtime === mtime) return cached.mod;
    const mod = await import(pathToFileURL(methodFile).href + `?t=${mtime}`) as HandlerModule;
    cache.set(methodFile, { mtime, mod });
    return mod;
  }

  // Fall back to handler.ts
  const handlerFile = join(base, "handler.ts");
  try { stats = await stat(handlerFile); } catch { return null; }

  const mtime = stats.mtimeMs;
  const cached = cache.get(handlerFile);
  if (cached?.mtime === mtime) return cached.mod;

  const mod = await import(pathToFileURL(handlerFile).href + `?t=${mtime}`) as HandlerModule;
  cache.set(handlerFile, { mtime, mod });
  return mod;
}

// --- Swagger spec generálás ---

async function scanRoutes(dir: string, base = ""): Promise<Array<{ path: string; method: string; file: string }>> {
  const out: Array<{ path: string; method: string; file: string }> = [];
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }

  for (const e of entries) {
    if (e.isDirectory()) {
      out.push(...await scanRoutes(join(dir, e.name), `${base}/${e.name}`));
    } else if (e.name === "handler.ts") {
      out.push({ path: base || "/", method: "get", file: join(dir, e.name) });
    } else {
      const match = e.name.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\.ts$/);
      if (match) {
        out.push({ path: base || "/", method: match[1].toLowerCase(), file: join(dir, e.name) });
      }
    }
  }
  return out;
}

async function buildSpec(): Promise<object> {
  const routes = await scanRoutes(join(process.cwd(), "routes"));
  const paths: Record<string, Record<string, unknown>> = {};

  for (const { path, method } of routes) {
    const mod = await loadHandler(path.replace(/^\//, "") || "/", method);
    const meta = (mod as { openapi?: Record<string, unknown> })?.openapi ?? {};
    const effectiveMethod = (meta.method as string | undefined) ?? method;

    // Convert [name] folder convention to OpenAPI {name} path parameters
    const openApiPath = path.replace(/\[([^\]]+)\]/g, '{$1}');
    const autoParams = [...openApiPath.matchAll(/\{([^}]+)\}/g)].map(m => ({
      name: m[1], in: 'path', required: true, schema: { type: 'string' }
    }));
    const allParams = [...autoParams, ...((meta.parameters as unknown[]) ?? [])];

    if (!paths[openApiPath]) paths[openApiPath] = {};
    paths[openApiPath][effectiveMethod] = {
      summary: (meta.summary as string | undefined) ?? path,
      ...(meta.description ? { description: meta.description } : {}),
      ...(allParams.length > 0 ? { parameters: allParams } : {}),
      ...(meta.requestBody ? { requestBody: meta.requestBody } : {}),
      responses: meta.responses ?? { 200: { description: "OK" } },
      tags: (meta.tags as string[] | undefined) ?? [path.split("/").filter(Boolean)[0] ?? "default"],
      ...(meta.security ? { security: meta.security } : {}),
    };
  }

  const apiTitle = process.env.API_TITLE ?? "Rododentron API";
  return {
    openapi: "3.0.0",
    info: { title: apiTitle, version: p9mVersion() ?? "0.0.0" },
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
    paths,
  };
}

// --- HTTP szerver ---

/** Where a request came from: Traefik's word for it, or the connection's own address */
function addressOf(req: IncomingMessage): string {
  const xff = req.headers["x-forwarded-for"];
  return clientAddress(req.socket.remoteAddress, Array.isArray(xff) ? xff.join(", ") : xff);
}

// Convert IncomingMessage to Web API Request
// Read into memory, so capped (services/bodyLimit): 2 MB, the largest Files upload for a signed-in one
// signal: aborts what only a client that is still there needs
async function toWebRequest(req: IncomingMessage, signal?: AbortSignal): Promise<Request> {
  const url = new URL(req.url ?? "/", `http://localhost`);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const body = await readBody(req, bodyLimit(req.method ?? "GET", url.pathname, headers));
  // Who is asking, for the sign-in limits and the audit log: set here, so a client cannot send its own
  headers.set(CLIENT_IP_HEADER, addressOf(req));
  return new Request(url.toString(), {
    method: req.method ?? "GET",
    headers,
    body: body.length > 0 ? new Uint8Array(body) : undefined,
    signal,
  });
}

// What it writes and reads, tried before anything needs it: without root, one closed folder stops it
const closed = [...unusable({ write: ["/app/data", process.env.TRAEFIK_DYNAMIC_DIR ?? "/app/traefik-dynamic"], read: [sandboxesDir()] }), ...certsUnreadable()];
if (closed.length) {
  for (const c of closed) console.error(`FATAL: ${c}`);
  process.exit(1);
}
console.log(`[tls] HTTPS ${syncTlsConfig()} (certs/tls.crt + certs/tls.key)`);
// The registry reads its notification secret from the data dir when it starts
notifySecret();

async function handle(req: IncomingMessage, res: ServerResponse, internal: boolean, scriptProof?: string): Promise<void> {
  // A proof counts only from the script socket, which has taken it off already and gives it here
  takeProof(req);
  const inside = takeInside(req);
  const certificate = await takeCertificate(req);
  const asked = requestPath(req.url ?? "/");
  if (asked === null) { res.writeHead(400).end("Bad Request"); return; }
  const path = asked;
  // The forwardAuth and the HTTP provider only on the internal port; nothing else there
  if (internalOnly(path) !== internal) { res.writeHead(404).end("Not Found"); return; }

  if (path.includes("..")) { res.writeHead(400).end("Bad Request"); return; }

  // Traefik's error-page middleware, for any host (a sandbox app's too): it keeps the original 404 status
  if (path === ERROR_PAGE_PATH) {
    try {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(await errorPage());
    } catch (err) {
      console.error("[error-page]", err);
      if (!res.headersSent) res.writeHead(500).end("Internal Server Error");
    }
    return;
  }

  // In strict Traefik lets nobody in without one. A connection from before it was turned on may still be open there
  if (!internal && !inside && !certificate && scriptProof === undefined && strictNow() && await fromTraefik(req.socket.remoteAddress)) {
    res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" }).end(JSON.stringify({ error: "This server asks for a client certificate" }));
    return;
  }

  // Who is asking, asked once, before anything needs it (the body limit is the first)
  const who = askedWith(path, req, scriptProof);
  // With a certificate asked for, a sandbox's own programs do with its token
  const from = who.authorization && !certificate && certificatesAsked() && await fromTraefik(req.socket.remoteAddress) ? await callingSandbox(addressOf(req)) : null;
  await withLogin({ ...who, ...(certificate ? { certificate } : {}), ...(from ? { from } : {}) }, () => answer(req, res, path, inside));
}

/** The rest of handle, with who is asking known (services/login/context.ts) */
async function answer(req: IncomingMessage, res: ServerResponse, path: string, inside: boolean): Promise<void> {
  const method = req.method ?? "GET";
  const refusal = inside ? insideRefusal(path) : null;
  if (refusal) { res.writeHead(refusal.status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify({ error: refusal.error })); return; }

  // The Hub host: only the Hub's own routes; Purgatorium's API, /mcp and /swagger never answer here
  if (isHubHost(req.headers.host)) {
    await answerWith(req, res, { log: ["[hub]"], body: () => "Internal Server Error" }, async () => ({ response: await handleHub(await toWebRequest(req)) }));
    return;
  }

  if (path === "/swagger" && !inside) {
    const page = swaggerPage();
    res.writeHead(200, page.headers).end(page.body);
    return;
  }
  if (path === "/mcp") {
    await answerWith(req, res, { log: ["[mcp]"], body: String }, async () => {
      const webReq = await toWebRequest(req);
      const caller = mcpCaller(webReq);
      if (caller instanceof Response) return { response: caller };
      // Per request: the tools listed depend on the caller's token
      // In the audit context: the tool calls' events get the client's address and channel mcp
      return { response: await runWithAuditContext({ ip: requestAddress(webReq), channel: "mcp" },
        () => refusingNames(createMcpHandler({ name: "p9m", version: repoInfo().version ?? undefined, include: mcpToolsFor(caller) }))(webReq)) };
    });
    return;
  }
  if (path === "/swagger.json") {
    const spec = await buildSpec();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(spec, null, 2));
    return;
  }

  if (path === "/") path = "/index";

  // Replace [name] dynamic segments: /sandboxes/foo -> /sandboxes/[name]
  // Walk the filesystem to find the matching route
  const routePath = await resolveRoutePath(path);
  if (routePath === null) { res.writeHead(404).end("Not Found"); return; }

  await answerWith(req, res, { log: ["Handler hiba [%s]:", path], body: String }, async () => {
    const handler = await loadHandler(routePath, method);
    if (!handler) { res.writeHead(404).end("Not Found"); return null; }

    if ("handle" in handler) {
      // Old-style Node.js handler
      await (handler as OldHandlerModule).handle(req, res);
      return null;
    }
    if (!("default" in handler)) { res.writeHead(500).end("Invalid handler module"); return null; }
    // New-style Web API handler
    // Reads only: a change that was asked for is made, whoever waits for it
    const webReq = await toWebRequest(req, method === "GET" ? goneSignal(res) : undefined);
    const response = await runWithAuditContext({ ip: requestAddress(webReq), channel: "api" }, () => (handler as NewHandlerModule).default(webReq));
    if (inside && isPage(response.headers.get("content-type"))) { await response.body?.cancel(); return { response: Response.json({ error: "Not found" }, { status: 404 }) }; }
    return { response, renewFor: webReq };
  });
}
// Traefik's addresses: only Traefik's X-Forwarded-For is believed (clientAddress)
startTraefikWatch();
// The console's HTTPS router, which asks browsers for a client certificate once there are any
watchConsoleTls();
const server = createServer((req, res) => handle(req, res, false));
server.listen(3000, () => console.log("Listening on :3000"));
// The admin scripts, from p9m-executor (no network there): the routes they use, as the admin (services/scriptSocket.ts)
void startScriptSocket(handle).catch(err => console.error("[scripts] socket failed:", err instanceof Error ? err.message : err));
// Only for Traefik on the internal network (not published, not on traefik-net with the sandboxes' frps and socat): app access
internalListenAddress().then(addr => {
  if (!addr) console.warn(`[internal] WARNING: not on the ${INTERNAL_NETWORK} network: port ${INTERNAL_PORT} listens on every address, so a sandbox can read every sandbox's name and its apps' access levels. Use the docker-compose.yml of this release.`);
  createServer((req, res) => handle(req, res, true)).listen(INTERNAL_PORT, addr ?? undefined, () => console.log(`Listening on ${addr ?? ""}:${INTERNAL_PORT} (internal: app access)`));
});

// Browser terminals: /sandboxes/:name/terminal upgraded to a websocket (checked before the upgrade)
attachTerminals(server);
// TLS-only TCP addresses for sandbox ports: Traefik passes *-tcp.<domain> on :443 through to this.
const tcpPort = Number(process.env.TCP_GATEWAY_PORT ?? 4443);
const tcpCreds = tcpTlsCredentials();
startTcpGateway({
  // In strict (services/consoleTls.ts) Traefik has no route here: these addresses cannot ask for a certificate
  closed: strictNow,
  port: tcpPort, key: tcpCreds.key, cert: tcpCreds.cert, resolve: (sni, signal, ip) => resolveTcpHost(sni, { signal, ip }),
  // SSH (<raw>-shell-tcp.<domain>) does not pass Sablier either: renew its session at once (it may be about to end),
  // then while bytes go through. Every 20 s: an idle_timeout may be under a minute
  keepAlive: (sni, lastTraffic) => {
    const sandbox = sshSandboxOf(sni);
    if (!sandbox) return () => {};
    const renew = () => { void primeSablierSession(sandbox, 1); };
    renew();
    return startTrafficKeepAlive(lastTraffic, renew, 20_000);
  },
  // <raw>-docker.<domain>: the sandbox's dockerd, TLS passed through untouched (its own CA and client certificates)
  passthrough: {
    match: sni => sni.endsWith(`-docker.${appsDomain()}`),
    resolve: (sni, signal) => resolveDockerHost(sni, { signal }),
    // Docker access does not pass Sablier: renew its session while bytes go through (a build, `docker logs -f`),
    // not for a connection that is only open (Docker Desktop keeps a context connected for its Builds view)
    keepAlive: (sni, lastTraffic) => {
      const sandbox = findSandboxDirByHost(sni);
      return sandbox ? startTrafficKeepAlive(lastTraffic, () => { void primeSablierSession(sandbox, 1); }) : () => {};
    },
  },
})
  .then(() => console.log(`[tcp] gateway on :${tcpPort} (certificate: ${tcpCreds.source})`))
  .catch(err => console.error("[tcp] gateway failed to start:", err));
startDeepSleepScheduler();
// p9m.access of the running sandboxes' apps, read every 10 s (Traefik reads the middlewares every 2 s)
startAccessRefresher();
// A running sandbox without a Sablier session (started outside p9m) would never sleep: open its session
startSessionWatch();
// A locked sandbox that fell asleep: its containers go, so that nothing starts it
startLockWatch();
// An SSH key its owner removed that is still in a sandbox: taken out
void executorFound.then(startKeyWatch);

// What the web does after the executor's work: sessions, routes (services/executorEvents.ts)
startExecutorEvents();
// The topbar's GitHub star and fork counts: fetched now, so the first page has them
repoInfo();
// Scans interrupted by a restart run again (their repos stay private meanwhile)
void resumeScans().catch(err => console.error("[registry] resuming scans:", err));
raiseConnectTimeout();
for (const w of resourceDefaults().warnings) console.warn(`[resources] ${w}`);
for (const w of subnetPool().warnings) console.warn(`[subnets] ${w}`);
for (const w of [...egressWarnings(process.env), ...egressSettingsWarnings(), ...egressNetMovedWarnings(process.env, gatewayAddresses())]) console.warn(`[egress] ${w}`);
// The gateways' questions on egress-net, before the migrations (which give sandboxes their gateway only when active)
const egressReady = startEgressServer().catch(err => console.error("[egress] failed to start:", err));
// What the gateways saw (data/egress/<sandbox>.json): written every minute, and when Purgatorium is stopped
setInterval(flushSeen, 60_000).unref();
// Ping's addresses in every gateway that started since they were given (its set is empty then), every 20 seconds;
// one round at a time
let pingRound: Promise<void> | null = null;
setInterval(() => { if (egressActive() && !pingRound) pingRound = pingSyncAll().finally(() => { pingRound = null; }); }, 20_000).unref();
// Entries allowed for an hour, when it is over: their addresses wait again
setInterval(() => { if (egressActive()) void expireEntries(); }, 20_000).unref();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { try { innerCarrier.stop(); flushSeen(); } finally { process.exit(0); } });
// The executor's events, in this log too (the Audit page, AUDIT_SYSLOG); its background work is its own. Each new start of
// it (an executor restarted alone) is told the ranges and the firewall's status again: its background work waits for them
void executorFound.then(() => startExecutorDrain(executor(), { onBoot: async () => { await egressReady; await announceToExecutor(); } }));
// The audit log opens at once: it needs nothing the migrations touch
startAudit();
listRuntimes() // names a runtime file that cannot be used, once
for (const warning of [...insecureConfigWarnings(process.env), ...hostMountWarnings(process.env), ...auditWarnings(process.env)]) console.warn(warning);


// --- Dynamic route resolution ---
// Matches /sandboxes/foo/start to routes/sandboxes/[name]/start

/** The route directory for a URL path, or null when no route matches (the URL path itself is never used as one). */
async function resolveRoutePath(urlPath: string): Promise<string | null> {
  const segments = urlPath.replace(/^\//, "").split("/");
  const routesDir = join(process.cwd(), "routes");
  const resolved = await matchSegments(routesDir, segments);
  return resolved;
}

async function matchSegments(dir: string, segments: string[]): Promise<string | null> {
  if (segments.length === 0) return "";

  const [head, ...rest] = segments;
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return null; }

  // Prefer exact match over dynamic
  // The path is built from the directory's own entry names, never from the URL's text
  const exactMatch = entries.find(e => e.isDirectory() && e.name === head);
  if (exactMatch) {
    const name = exactMatch.name;
    const subResult = rest.length === 0
      ? name
      : await matchSegments(join(dir, name), rest).then(r => r !== null ? `${name}/${r}` : null);
    if (subResult !== null) return subResult;
  }

  // Try dynamic segment [name]
  const dynamicMatch = entries.find(e => e.isDirectory() && e.name.startsWith("[") && e.name.endsWith("]"));
  if (dynamicMatch) {
    const dynName = dynamicMatch.name;
    if (rest.length === 0) return dynName;
    const subResult = await matchSegments(join(dir, dynName), rest);
    if (subResult !== null) return `${dynName}/${subResult}`;
  }

  return null;
}
