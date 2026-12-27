# App access

By default a web app in a sandbox opens only for its sandbox's owner (and the admin): an app is made public on purpose, not by forgetting a label. A builder chooses, app by app, who opens it, with a label on the app's container:

| `p9m.access`  | Who opens the app's web address                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `public`      | Anyone; while the server [asks for a certificate](https://csakaszamok.github.io/p9m/0.29/web-ui/#certificates), anyone who has one.                                                         |
| `certificate` | Whoever has a client certificate for this sandbox, without signing in; the sandbox's owner and the admin with their own. See [With a certificate](#with-a-certificate).                     |
| `domain`      | Anyone who can sign in to this Purgatorium (its sign-in allowlist, `OIDC_ALLOWED_DOMAINS` and `OIDC_ALLOWED_EMAILS`), and the admin.                                                        |
| `invited`     | The people its `p9m.allow` lists, who sign in on the [Hub](https://csakaszamok.github.io/p9m/0.29/hub/index.md); the sandbox's owner, and the admin. See [Invited people](#invited-people). |
| `owner`       | The sandbox's owner, and the admin.                                                                                                                                                         |

```
services:
  admin:
    build: .
    ports: ["8080:8080"]
    restart: unless-stopped
    labels:
      p9m.access: public    # or domain; owner when there is no label
```

An app without the label gets the server's default, `APPS_ACCESS_DEFAULT` (`owner` unless set; a company may set `domain`; `public` is how it was before 0.12.12). A value that is not one of these (a typo such as `privat`) means `owner`, and the sandbox's **Details** tab says so. The **App ports** tab marks each app that is not public: *Owner only*, *Your domain*, *Certificate*, *Invited: 2*.

An admin-granted name without the sandbox prefix ([Names without the sandbox prefix](https://csakaszamok.github.io/p9m/0.29/networking/#names-without-the-sandbox-prefix)) has its app's level: the same sign-in, on the short address.

While the server [asks for a certificate](https://csakaszamok.github.io/p9m/0.29/web-ui/#certificates), every app needs one on top of its level: a `public` or a `certificate` app also one for its sandbox, an app with a sign-in the viewer's own.

## What a visitor sees

The first time someone opens an app that is not public, their browser makes a short hop to Purgatorium: they sign in if they are not signed in yet, and come straight back to the app. That gives them a cookie for that one app's address, for 8 hours (`APP_COOKIE_HOURS`, up to 7 days, never past the 7-day end of the Purgatorium sign-in it came from; the sign-in's idle timeout does not end it). Signing out of Purgatorium ends that person's app cookies on every app and device. Someone who may not open it sees a page that says so (*This app is open only to its owner*) and which account they are signed in with.

Purgatorium's own sign-in never reaches an app: the cookie an app's address gets says only that this person may view this app, and Purgatorium takes it off every request before the app sees it, so an app cannot use it to act as its visitor.

An asleep app is woken only for someone who may open it: an anonymous visitor of an owner-only app gets the sign-in hop, not a waking sandbox.

## The app knows who is viewing

Behind `domain` and `owner`, every request to the app carries `X-P9m-User: <their e-mail>` (`admin` for the admin). An app can greet its visitor with it, or use it as its own sign-in. Purgatorium removes an `X-P9m-User` that a visitor sends themselves, also for public apps, so the header can be trusted, but only behind Purgatorium.

## From an agent, a script or CI

An app that is not public sends a request without its cookie to the browser sign-in, so an agent or script that manages the sandbox cannot open it with a plain `curl`. With the sandbox's access token it asks for a ticket instead: `POST /sandboxes/<name>/app-ticket` with `{ "app": "<the app's address>" }` (the MCP tool `app_ticket`). The answer is a URL that works once, for 60 seconds; opening it sets that app's cookie, for 1 hour:

```
url=$(curl -sf -X POST -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' -d '{"app":"https://shop-web.example.com/"}' https://p9m.example.com/sandboxes/p9m-shop/app-ticket | jq -r .url)
jar=$(mktemp)
curl -sf -c "$jar" -L "$url" > /dev/null
curl -sf -b "$jar" https://shop-web.example.com/api/health
rm -f "$jar"
```

The cookie file opens the app as its owner for an hour: keep it out of the project folder (a temporary file, as above), so it never ends up in a commit.

The app sees the sandbox's owner in `X-P9m-User`. The owner signing out of Purgatorium ends this cookie too: ask for a new ticket. Only the owner may ask, and only for the sandbox's own apps (the admin too: not for someone else's); the token never reaches the app. A public app needs no ticket.

## Installable apps (PWA)

An installed app (Chrome's WebAPK, an iPhone's home screen) opens without the hop to Purgatorium as long as its cookie lasts: set `APP_COOKIE_HOURS=168` for an app used daily (a sign-in hop about once a week remains; it opens in the browser that one time).

The installer fetches the manifest and the icons without the visitor's cookies, so an app behind `domain` or `owner` cannot hand them out itself. Serve the files the installer needs from a `public` app (its own container with `p9m.access: public`), and keep the app itself protected.

## With a certificate

To show one app to a customer who has no account here, give them a certificate for its sandbox:

```
    labels:
      p9m.access: certificate
```

1. On **Settings → Certificates** choose **+ New certificate**, and under **Opens** the sandbox.
1. Send them the **Invitation link** in a private message, and the app's address. The link puts the certificate on their device ([Certificates](https://csakaszamok.github.io/p9m/0.29/web-ui/#certificates)).
1. They open the app's address, and the browser asks which certificate to use. There is nothing to sign in to.
1. **What it opens:** the `certificate` apps of that one sandbox, and while the server asks everyone for a certificate its `public` ones too. Not its `domain`, `invited` and `owner` apps, not another sandbox, the console, the Hub, the registry or an access token.
1. **Without one** the address says *This app asks for a certificate*, and does not wake the sandbox. The sandbox's owner and the admin get in with a certificate of their own that opens everything; being signed in is not enough. The server need not ask everyone for one.
1. **To end it,** revoke the certificate: the next request is refused. It belongs to the sandbox's owner, counts among their 20, and is valid for a year.
1. It needs [HTTPS](https://csakaszamok.github.io/p9m/0.29/https/index.md). The app gets no `X-P9m-User`, and has no TCP address, like any app that is not public.
1. While a sandbox on the server has such an app, a browser that has a certificate of this server may ask which one to use at the other apps too. They open without one as before.
1. A copy of a sandbox, or a new one made from a backup, has a name of its own, so it needs new certificates.

## Invited people

To let your own customers use an app, without them becoming builders (no sandboxes, no tokens, no console), make it `invited` and list them:

```
services:
  web:
    build: .
    ports: ["8080:8080"]
    labels:
      p9m.access: invited
      p9m.allow: "anna@customer.com,@partner.org"
```

- **Who gets in:** the sandbox's owner, the admin, and the people `p9m.allow` lists, if the administrator lets them sign in to the Hub at all (`HUB_ALLOWED_DOMAINS`, `HUB_ALLOWED_EMAILS`, or a builder's list). So a builder decides who may open their app, and the administrator decides who may sign in. A builder not on the list does not get in: `invited` does not include `domain`.
- **`p9m.allow`:** a comma list of e-mail addresses and whole domains (`@partner.org` is that domain only, not its subdomains), case-insensitive, at most 200 (an apostrophe in an address, `o'brien@customer.com`, is fine). One entry that is not valid makes the whole list empty (only the owner and the admin get in), and the sandbox's **Details** tab says so. No list: the owner and the admin only. On an app that is not `invited` the label is ignored, with a warning.
- **Signing in:** they open the app's link; the app sends them to the Hub's sign-in page and, once signed in, straight back. They never need the Hub's list of apps, and Purgatorium's own sign-in refuses them. They sign in with the same single sign-on provider as the builders, so they need an account there: with Google, any Google account; with a company directory they cannot join, `invited` cannot let them in.
- **The Hub must be on** (`HUB_ENABLED=true`, see [Hub](https://csakaszamok.github.io/p9m/0.29/hub/index.md)). Without it, an `invited` app opens only for its owner and the admin, and the **Details** tab says so.
- **How long:** the app's cookie lasts `APP_COOKIE_HOURS`, never past the end of their Hub sign-in. **Signing out of the Hub** ends their app cookies and their Hub sign-in on every device (signing out of Purgatorium does too). Taken off the Hub's lists, they are out at their next request; taken off `p9m.allow`, within about 12 seconds of the deploy.
- The app sees them in `X-P9m-User`, as for the other levels, and an `invited` app has no TCP address, like any app that is not public.
- A new or changed label applies within about 12 seconds, as for the other levels (see [Timing and failures](#timing-and-failures)); `invited` counts as not public there.
- On the Hub, an `invited` app with `p9m.publish` shows only to the people who may open it, and never in the Hub's feeds.

## Streaming

An app's web address passes a response on as the app writes it: Server-Sent Events and streamed answers work behind `domain` and `owner` as well. A long-open stream or WebSocket does not by itself keep a sandbox awake: without other web requests it sleeps after its idle timeout and the connection drops, so a client should reconnect.

## Not covered

- **The TCP addresses** (databases, SSH, Docker) are not HTTP, so no sign-in stands in front of them. That is why an app that is not `public` has no TCP address (since 0.18.11): only a container that asks for one with `p9m.tcp: "true"`, protected by its own password (the label overrides `p9m.access`, so never put it on a web app); SSH and Docker by their keys. See [Isolation and TCP addresses](https://csakaszamok.github.io/p9m/0.29/networking/#tls-tcp-addresses).
- **Other sandboxes do not get a way around it** since 0.12.23: a sandbox is on its own network, so another sandbox reaches its apps only through their addresses, like anyone ([Isolation and TCP addresses](https://csakaszamok.github.io/p9m/0.29/networking/index.md)).
- **Webhooks and API clients without a browser** cannot make the sign-in hop. Keep an app that receives webhooks, or that a script or a mobile app calls, `public` for now.

## Timing and failures

- A new or changed label applies within about 12 seconds of the deploy (Purgatorium reads the running sandboxes' labels every 10 s; Traefik asks Purgatorium every 2 s). Until then the sandbox goes by what Purgatorium last knew of it: in a sandbox whose apps were all public, a newly deployed `owner` app (with the label, or without one) is open for those seconds. For an app that must never be open, not even briefly, publish its port on `127.0.0.1` first and on all interfaces only after a few seconds, or deploy it into a sandbox that already has a `domain` or `owner` app.
- A sandbox whose apps are all public does not depend on Purgatorium while it runs, as before. One with a `domain` or `owner` app does: while Purgatorium is down, those apps do not open (it fails closed); public sandboxes keep working.
- The check is per sandbox (one router serves all its apps): in a sandbox with a `domain` or `owner` app, its **public** apps also need Purgatorium. Keep an app that must stay reachable while Purgatorium is down (a webhook receiver, a status page) in a sandbox whose apps are all public.
- If Traefik restarts while Purgatorium is down, no sandbox app opens until Purgatorium is back (Traefik has not yet read the access middlewares).

## On the Hub

An owner-only app, or one that opens with a certificate, is not published on the [Hub](https://csakaszamok.github.io/p9m/0.29/hub/index.md), even with `p9m.publish` (the **Details** tab says so: set `p9m.access: domain`). A `domain` app shows to Hub viewers who can sign in to Purgatorium itself; viewers who can sign in only to the Hub (`HUB_ALLOWED_*`) see the public apps.

## Settings

| Variable              | Default   |                                                                                                                                                  |
| --------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `APPS_ACCESS_DEFAULT` | `owner`   | The level of an app without `p9m.access`: `owner`, `domain` or `public`.                                                                         |
| `APP_COOKIE_HOURS`    | `8`       | How long an app's cookie lasts after signing in for it: whole hours, 1 to 168, never past the 7-day end of the Purgatorium sign-in it came from. |
| `APP_ACCESS_SECRET`   | generated | Signs the app cookies and the one-time sign-in tickets. Without it Purgatorium generates one into `data/app-access.key` and keeps it.            |
