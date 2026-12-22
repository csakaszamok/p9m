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
import { startLockWatch } from "./services/lockWatch";
import { startExecutorEvents } from "./services/executorEvents";
import { startTrafficKeepAlive } from "./services/trafficKeepAlive";
import { openSignInWarning } from "./services/allowlist";
import { requestPath } from "./services/requestPath";
import { insecureConfigWarnings, insecureConfigErrors, hostMountWarnings, auditWarnings, egressWarnings, egressSettingsWarnings, egressNetMovedWarnings } from "./services/configWarnings";
import { egressActive, gatewayAddresses } from "./services/egress/gateways";
import { expireEntries } from "./services/egress/actions";
import { pingSyncAll } from "./services/egress/ping";
import { startEgressServer, announceToExecutor } from "./services/egress/server";
import { flushSeen } from "./services/egress/seen";
import { syncTlsConfig } from "./services/tlsConfig";
import { raiseConnectTimeout } from "./services/outboundNet";
import { startTcpGateway } from "./services/tcpGateway";
import { resolveTcpHost, sshSandboxOf, resolveDockerHost } from "./services/tcpRoutes";
import { findSandboxDirByHost, primeSablierSession } from "./services/wake";
import { tcpTlsCredentials } from "./services/tcpCert";
import { ensureKeyPair } from "./services/registryAuth";
import { stat, readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { writeWebResponse, readBody } from "./services/http";
import { bodyLimit } from "./services/bodyLimit";
import { attachTerminals } from "./services/terminalServer";
import { CLIENT_IP_HEADER, clientAddress, startTraefikWatch } from "./services/loginGuard";
import { getCookie, SESSION_COOKIE, setsSessionCookie, touchedSessionCookie } from "./services/session";
import { repoInfo, p9mVersion } from "./services/repoInfo";
import { isHubHost } from "./services/hub/config";
import { handleHub } from "./services/hub/router";
import { mcpCaller, mcpToolsFor } from "./services/mcp";
import { runWithAuditContext } from "./services/audit/context";
import { requestAddress } from "./services/clientIp";
// From the base image (ghcr.io/csakaszamok/rododentron): the API routes as MCP tools
import { createMcpHandler } from "./mcp-core";
import { startExecutorBackground } from "./services/executor/background";
import { resumeScans } from "./services/registryScans";
import { notifySecret } from "./services/notifySecret";
import { resourceDefaults } from "./services/resources";
import { subnetPool } from "./services/subnetPool";
import { startScriptSocket } from "./services/scriptSocket";
import { certsUnreadable, unusable } from "./services/webData";
import { sandboxesDir } from "./services/sandboxPaths";
import { initExecutor, executor, serverWarnings } from "./services/executor/index";
import { startExecutorDrain } from "./services/executor/drain";

// Which executor: the p9m-executor container's socket, or with an old docker-compose.yml this process (loudly).
// Settled before anything else: a call made meanwhile waits for it. No executor at all: exit, the container restarts.
const executorKind = initExecutor().catch(err => { console.error("[executor]", err instanceof Error ? err.message : err); process.exit(1); });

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
  const hasAuth = !!TOKEN;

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
      ...(meta.security ? { security: meta.security } : hasAuth ? { security: [{ bearerAuth: [] }] } : {}),
    };
  }

  const apiTitle = process.env.API_TITLE ?? "Rododentron API";
  return {
    openapi: "3.0.0",
    info: { title: apiTitle, version: p9mVersion() ?? "0.0.0" },
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
    ...(hasAuth ? { security: [{ bearerAuth: [] }] } : {}),
    paths,
  };
}

const SWAGGER_UI = `<!DOCTYPE html>
<html><head><title>Rododentron API</title><meta charset="utf-8">
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist/swagger-ui.css"></head>
<body style="margin:0"><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:"/swagger.json",dom_id:"#ui",deepLinking:true,layout:"BaseLayout",persistAuthorization:true})</script>
</body></html>`;

// --- HTTP szerver ---

const TOKEN = process.env.TOKEN;

function authorized(req: IncomingMessage): boolean {
  if (!TOKEN) return true;
  const header = req.headers.authorization;
  if (header === `Bearer ${TOKEN}`) return true;
  const qs = new URL(req.url ?? "/", "http://localhost").searchParams;
  return qs.get("token") === TOKEN;
}

// Convert IncomingMessage to Web API Request
// Read into memory, so capped (services/bodyLimit): 2 MB, the largest Files upload for a signed-in one
async function toWebRequest(req: IncomingMessage): Promise<Request> {
  const url = new URL(req.url ?? "/", `http://localhost`);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const body = await readBody(req, bodyLimit(req.method ?? "GET", url.pathname, headers));
  // Who is asking, for the sign-in limits and the audit log: set here, so a client cannot send its own
  const xff = req.headers["x-forwarded-for"];
  headers.set(CLIENT_IP_HEADER, clientAddress(req.socket.remoteAddress, Array.isArray(xff) ? xff.join(", ") : xff));
  return new Request(url.toString(), {
    method: req.method ?? "GET",
    headers,
    body: body.length > 0 ? new Uint8Array(body) : undefined,
  });
}

/** A body over the cap (readBody): 413, and the connection closed so the rest is not read. */
function tooLarge(err: unknown, res: ServerResponse): boolean {
  if ((err as { status?: number }).status !== 413 || res.headersSent) return false;
  res.writeHead(413, { "Content-Type": "application/json", Connection: "close" }).end(JSON.stringify({ error: `Request body too large` }));
  return true;
}

const configErrors = insecureConfigErrors(process.env);
if (configErrors.length) {
  for (const e of configErrors) console.error(`FATAL: ${e}`);
  console.error("FATAL: refusing to start — fix the settings above in .env, then docker compose up -d.");
  process.exit(1);
}
// What it writes and reads, tried before anything needs it (WEB_USER: without root, one closed folder stops it)
const closed = [...unusable({ write: ["/app/data", process.env.TRAEFIK_DYNAMIC_DIR ?? "/app/traefik-dynamic"], read: [sandboxesDir()] }), ...certsUnreadable()];
if (closed.length) {
  const root = process.getuid?.() === 0;
  for (const c of closed) console.error(`${root ? "WARNING" : "FATAL"}: ${c}`);
  if (!root) process.exit(1);
}
console.log(`[tls] HTTPS ${syncTlsConfig()} (certs/tls.crt + certs/tls.key)`);
// The registry mounts the certificate and the healthcheck waits for it, so on a
// fresh install it has to exist before the first sandbox is created.
ensureKeyPair();
// The registry reads its notification secret from the data dir when it starts
notifySecret();

async function handle(req: IncomingMessage, res: ServerResponse, internal: boolean): Promise<void> {
  const asked = requestPath(req.url ?? "/");
  if (asked === null) { res.writeHead(400).end("Bad Request"); return; }
  let path = asked;
  // The forwardAuth and the HTTP provider only on the internal port; nothing else there
  if (internalOnly(path) !== internal) { res.writeHead(404).end("Not Found"); return; }
  const method = req.method ?? "GET";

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

  // The Hub host: only the Hub's own routes; Purgatorium's API, /mcp and /swagger never answer here
  if (isHubHost(req.headers.host)) {
    try {
      await writeWebResponse(await handleHub(await toWebRequest(req)), res);
    } catch (err) {
      if (tooLarge(err, res)) return;
      console.error("[hub]", err);
      if (!res.headersSent) res.writeHead(500).end("Internal Server Error");
    }
    return;
  }

  if (path === "/swagger") {
    res.writeHead(200, { "Content-Type": "text/html" }).end(SWAGGER_UI);
    return;
  }
  if (path === "/mcp") {
    try {
      const webReq = await toWebRequest(req);
      const caller = mcpCaller(webReq);
      const out = caller instanceof Response ? caller
        // Per request: the tools listed depend on the caller's token
        // In the audit context: the tool calls' events get the client's address and channel mcp
        : await runWithAuditContext({ ip: requestAddress(webReq), channel: "mcp" },
          () => createMcpHandler({ name: "p9m", version: repoInfo().version ?? undefined, include: mcpToolsFor(caller) })(webReq));
      await writeWebResponse(out, res);
    } catch (err) {
      if (tooLarge(err, res)) return;
      console.error("[mcp]", err);
      if (!res.headersSent) res.writeHead(500).end(String(err));
    }
    return;
  }
  if (path === "/swagger.json") {
    const spec = await buildSpec();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(spec, null, 2));
    return;
  }

  if (!authorized(req)) { res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end("Unauthorized"); return; }

  if (path === "/") path = "/index";

  // Replace [name] dynamic segments: /sandboxes/foo -> /sandboxes/[name]
  // Walk the filesystem to find the matching route
  const routePath = await resolveRoutePath(path);
  if (routePath === null) { res.writeHead(404).end("Not Found"); return; }

  try {
    const handler = await loadHandler(routePath, method);
    if (!handler) { res.writeHead(404).end("Not Found"); return; }

    if ("handle" in handler) {
      // Old-style Node.js handler
      await (handler as OldHandlerModule).handle(req, res);
    } else if ("default" in handler) {
      // New-style Web API handler
      const webReq = await toWebRequest(req);
      const webRes = await runWithAuditContext({ ip: requestAddress(webReq), channel: "api" }, () => (handler as NewHandlerModule).default(webReq));
      // Opening a page is doing something: the session's idle time starts again (background polls are not pages)
      if (method === "GET" && req.headers["sec-fetch-mode"] === "navigate" && !setsSessionCookie(webRes.headers.getSetCookie())) {
        const touched = touchedSessionCookie(getCookie(webReq, SESSION_COOKIE));
        // A Response.redirect() has immutable headers: that page is not opened, nothing to renew
        if (touched) try { webRes.headers.append("set-cookie", touched); } catch { /* immutable */ }
      }
      await writeWebResponse(webRes, res);
    } else {
      res.writeHead(500).end("Invalid handler module");
    }
  } catch (err) {
    if (tooLarge(err, res)) return;
    // The path as an argument, not in the format string: a % in the URL is not a format directive
    console.error("Handler hiba [%s]:", path, err);
    if (!res.headersSent) res.writeHead(500).end(String(err));
  }
}
// Traefik's addresses: only Traefik's X-Forwarded-For is believed (clientAddress)
startTraefikWatch();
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

// What the web does after the executor's work: sessions, routes (services/executorEvents.ts)
startExecutorEvents();
// The topbar's GitHub star and fork counts: fetched now, so the first page has them
repoInfo();
// OIDC with no OIDC_ALLOWED_DOMAINS / OIDC_ALLOWED_EMAILS (only with OIDC_ALLOW_ANYONE=true): anyone with an account at the provider gets in
{ const open = openSignInWarning(); if (open) console.warn(open); }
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
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { try { flushSeen(); } finally { process.exit(0); } });
void executorKind.then(kind => {
  if (kind === "socket") {
    // Its events, in this log too (the Audit page, AUDIT_SYSLOG); its background work is its own. Each new start of it
    // (an executor restarted alone) is told the ranges and the firewall's status again: its background work waits for them
    startExecutorDrain(executor(), { onBoot: async () => { await egressReady; await announceToExecutor(); } });
    return;
  }
  // An old docker-compose.yml: the executor's own work here, as before: samplers, the registry's clean-up, the
  // migrations (once the firewall has its answer) and backups
  const say = () => { for (const w of serverWarnings()) console.warn(w); };
  say();
  setInterval(say, 3_600_000).unref();
  startExecutorBackground({ egressReady });
});
// The audit log opens at once: it needs nothing the migrations touch
startAudit();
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
