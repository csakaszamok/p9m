# Linking two servers
A sandbox on one Purgatorium can reach the sandboxes of another one that is behind a firewall: on a company network, at home, on a laptop. The other server connects **out** to the first over a reverse tunnel ([frp](https://github.com/fatedier/frp)), like a small site-to-site VPN for sandboxes. It needs no open port, no public address and no DNS record.

```
sandbox on the main server → its Traefik → server-link  ⇐ tunnel ⇐  server-link-to → Traefik → sandbox on the other server
```

- **The main server** is the one the other can reach, such as `example.dev`.
- **The other server** is the one behind the firewall. It keeps its own domain, users, sign-in and certificates.

A program in a sandbox of the main server uses the other sandbox's normal address, `https://shop-web.lab.example.org` or `shop-db-tcp.lab.example.org:443`. The main server passes the TLS on unopened: the program sees the other server's certificate. A sleeping sandbox wakes for the call, as for any visitor.

## Setting it up
Make a key once, the same on both servers: `openssl rand -hex 32`.

In `.env` on the main server (`HOST_DOMAIN=example.dev`):

```
# The other server's APPS_DOMAIN, or its HOST_DOMAIN without one
LINK_DOMAIN=lab.example.org
LINK_KEY=<the key>
```

In `.env` on the other server:

```
# link.<HOST_DOMAIN> of the main server
LINK_TO=link.example.dev
LINK_KEY=<the key>
```

Then `docker compose up -d` on both. `docker compose logs server-link-to` on the other server says `start proxy success` when the link is there. It comes back by itself after a restart of either server.

What it needs:

- **HTTPS on the main server** with a certificate the other server trusts, covering `link.example.dev` (`*.example.dev` does). The key goes only to a server that has it. With a CA of your own, put its certificate into `link-certs/` on the other server and set `LINK_CA=/certs/<file>`.
- **The way out** from the other server to port 443 of the main one (another port: `LINK_TO_PORT`).
- **The [egress firewall](egress.md)** on the main server, on by default: it tells the sandboxes where the other server's names are.
- **The other server's certificate**, trusted by the calling program. A self-signed one has to be given to the program.
- **[Strict mode](security.md) on the main server:** the link needs a client certificate of the main server too. Put it, certificate and key in one PEM file, into `link-certs/` on the other server, readable by user `10009`, and set `LINK_CERT=/certs/<file>`. Without it `server-link-to`'s log says `connect to server error: EOF`.

## Who gets in
The link opens a way, not a door: the other server asks a caller for the same as it asks anyone from outside.

- A web app answers a program only when it is `public` ([App access](app-access.md)), or asks for its own login. An `owner` or `domain` app sends the caller to the sign-in page.
- A database or another TCP service answers at its [`-tcp` address](networking.md#tls-tcp-addresses), with its own password.
- A sleeping sandbox [wakes](sleep-wake.md) at a call over the link as at any other. A `-tcp` connection waits for it; a web request gets the waiting page until the app is there, with status 200, so a program should look at what it got and ask again.
- In strict mode on the other server, the caller needs a client certificate of that server.

!!! warning "Every sandbox of the main server can use the link"
    There is no choice by sandbox yet, and the egress firewall's lists do not apply to it: the other server's names count as the main server's own. When the other server has no `APPS_DOMAIN` of its own, its web UI's sign-in page can be reached through the link too. Link only servers whose users you trust with that.

From the internet nobody gets through: the main server passes on only what comes from its own sandboxes. The other server's sandboxes get nothing new on the main one; they reach it at its public address, if their firewall lets them.

**The key is what guards the link.** Whoever has it can put a server of their own in the other one's place, so keep it as safe as a password. On the main server, `link.<HOST_DOMAIN>` answers anyone who reaches its HTTPS port, and asks for the key; in strict mode Traefik asks for a client certificate first.

While `LINK_DOMAIN` is set, the [app name](networking.md#names-without-the-sandbox-prefix) `link` is Purgatorium's own: an app that was granted it needs another.

**To end a link,** remove `LINK_DOMAIN` on the main server, or change `LINK_KEY` there, and run `docker compose up -d`. Revoking the link's client certificate is not enough: at this address only its signer and its dates are looked at. When it runs out, the link does not come back until the other server has a new one.

## What it does not do
- **Only HTTPS and TLS on port 443.** The main server answers a plain `http://` address with a redirect to `https://`.
- **One other server** for each main server.
- **No shared list, users or quotas:** each server has its own web UI.
- **The other server sees one visitor:** the calls come from `server-link-to`'s address, whichever sandbox made them.
