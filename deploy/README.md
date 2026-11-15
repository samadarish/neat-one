# Production deployment

For signup and Google activation, see [authentication setup](../docs/authentication-setup.md) for provider settings, callback URLs, and the default-off BFF flags.

The public site and customer console are one product but have separate runtime targets:

- Build and publish the public site from the repository root with `npm run build:site`.
- Run the console, BFF, and Redis on the VPS with `deploy/compose.yaml`.

The admin analytics dashboard adds an isolated PostgreSQL service. Follow the
[analytics release and backup instructions](../docs/website-analytics.md) and set
`ANALYTICS_DB_PASSWORD` before using the updated Compose configuration.

## 1. Validate the release

Use Node 22.13 or newer and deploy a clean, committed revision.

```sh
npm ci
npm run check
git status --short
```

The final command should be empty before building production containers.

## 2. Create the private environment file

```sh
cp deploy/.env.example deploy/.env
git rev-parse --short=12 HEAD
openssl rand -base64 48
```

Put the commit ID in `PORTAL_IMAGE_TAG` and the generated value in
`SESSION_ENCRYPTION_KEY`. Never commit `deploy/.env`; it is ignored by Git.

Keep `PUBLIC_SITE_ORIGINS` limited to the real HTTPS public domains. The session
cookie is intentionally host-only and SameSite=Lax, so an unrelated preview
domain cannot provide authenticated header or sign-out behavior.

Leave every `ENABLE_*_WRITES` flag set to `false` for the first deployment.
Enable API-key, profile, redemption, and announcement writes individually only
after testing each operation and its rollback path with a disposable account.

## 3. Build and start the console stack

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml build --pull
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d
docker compose --env-file deploy/.env -f deploy/compose.yaml ps
```

Point `console.kineticrouter.com` at the VPS, install
`deploy/caddy/console.kineticrouter.com.caddy` in the active Caddy configuration,
and reload Caddy. Caddy terminates TLS and routes `/portal/*` and `/readyz` to
the BFF; all other console paths go to the web container.

### When the console is proxied through Cloudflare

Without trusted proxy configuration, Caddy sees Cloudflare edge addresses and
unrelated visitors can share the BFF's sign-in rate limit. If the console DNS
record is proxied, merge these settings into the existing global Caddyfile block:

```caddyfile
{
  servers {
    trusted_proxies static <current Cloudflare IPv4 and IPv6 CIDRs>
    trusted_proxies_strict
    client_ip_headers CF-Connecting-IP
  }
}
```

Replace the placeholder with the complete current [Cloudflare IP ranges](https://www.cloudflare.com/ips/).
The console snippet forwards Caddy's verified `{client_ip}` as a single
`X-Forwarded-For` value. Keep the BFF port bound to loopback. Trust only the actual
proxy ranges, so direct requests cannot choose their rate-limit identity through
forged headers. See [Caddy trusted proxies](https://caddyserver.com/docs/caddyfile/options#trusted-proxies)
and [Cloudflare request headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip).
Validate the complete Caddyfile before reloading it. DNS-only deployments do not
need this global proxy configuration.

### Optional: reach Sub2API privately and pass customer addresses

By default the BFF calls Sub2API at its public address, and Sub2API sees every
portal customer as one address. When Sub2API runs in Docker on the same host,
both can be changed. Each step is independent of the next; stop after any of them.

**1. Private route.** Create a network that holds only the Sub2API application
container and the BFF, and attach Sub2API to it:

```sh
docker network create kr-upstream
docker network connect kr-upstream sub2api
```

`docker network connect` lasts until that container is recreated. To keep it,
declare the network in Sub2API's own compose file (`kr-upstream` as an external
network, listed under the application service). Do not join the BFF to
Sub2API's default network: a Sub2API stack normally has its own `redis` and
`postgres` services, and a shared network would expose each stack's stores to
the other.

Then set the two values in `deploy/.env` and add the override file:

```sh
SUB2API_DOCKER_NETWORK=kr-upstream
SUB2API_INTERNAL_URL=http://sub2api:8080
```

```sh
docker compose --env-file deploy/.env -f deploy/compose.yaml -f deploy/compose.private-upstream.yaml up -d
curl --fail https://console.kineticrouter.com/readyz
```

`sub2api:8080` is the container name and port of a default Sub2API install;
use your own if they differ. Sign in, open Usage, and send one Playground
message. Google sign-in keeps using the public address; to move it too, test a
full Google sign-in with `SUB2API_OAUTH_BASE_URL` set to
`http://sub2api:8080/api/v1`, and remove the setting again if it fails.

On the private route, Sub2API records a Docker-internal address for Playground
requests where it recorded the server's address before.

**2. Customer addresses.** Sub2API only believes a forwarded address from a
proxy it trusts. Add the `kr-upstream` subnet to `server.trusted_proxies` in
Sub2API's `config.yaml`, restart it, then set `SUB2API_FORWARD_CLIENT_IP=true`
in `deploy/.env` and restart the BFF.

```sh
docker network inspect kr-upstream --format '{{(index .IPAM.Config 0).Subnet}}'
```

Check it with one deliberately wrong password from your own connection:
Sub2API's log should show your address, not a `172.x` Docker address. This
has no effect on the public route, where the proxy in front of Sub2API
replaces the header.

To go back, drop the override file from the compose command and set
`SUB2API_FORWARD_CLIENT_IP=false`.

## 4. Verify before enabling writes

```sh
curl --fail http://127.0.0.1:3101/healthz
curl --fail https://console.kineticrouter.com/readyz
curl --fail --head https://console.kineticrouter.com/
```

Confirm sign-in, session refresh, sign-out, read-only dashboard data, and the
public-site account menu. Then enable and test one write gate at a time.

For rollback, check out the previous committed release, restore its immutable
`PORTAL_IMAGE_TAG`, rebuild, and run `docker compose ... up -d` again. Do not
delete the Redis volume during a routine rollback.
