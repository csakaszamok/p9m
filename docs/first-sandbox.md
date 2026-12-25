# First sandbox

```bash
# Create a sandbox
curl -X POST http://localhost:8081/sandboxes \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"idle_timeout": "30m"}'

# Response (abridged)
{
  "name": "p9m-k3x9q2",
  "tunnel_urls": ["k3x9q2-inner-http-echo-port5678.lvh.me", "..."],
  "registry_url": "registry.lvh.me",
  "registry_username": "k3x9q2",
  "registry_password": "...",
  "docker_access": { "host": "k3x9q2-docker.lvh.me", "state": "ready" },
  "extras": {}
}
```

Purgatorium names the sandbox: take its name from the answer. A request with a `name` is refused.

Sign in at `http://p9m.<HOST_DOMAIN>` to create sandboxes in the browser or mint a personal access token for your agents.

With `"template": "portainer"` the sandbox also gets Portainer, and `extras` has its `portainer_url` and `portainer_password`.
