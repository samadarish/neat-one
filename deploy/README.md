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

Point `console.kineticrouter.com` at the VPS. Caddy terminates TLS and routes
`/portal/*` and `/readyz` to the BFF. Other console paths go to the web container.

### Install the console Caddy configuration

Use [the console Caddyfile](caddy/console.kineticrouter.com.caddy) as a standalone
configuration or merge it into the active Caddyfile. On a shared server, merge
`log default` into the one global options block at the top and install the
`console.kineticrouter.com` site block separately. If the default logger already
has a custom format, preserve it as the wrapped format and add the two field
filters to it. Apply the same filters to any additional log destinations.

Keep **both** filters. The site logger writes access records. The default logger
can also record request headers when a proxy connection fails. The filters
remove the Connect pairing headers from logs while forwarding both to the BFF.
Exclude those headers and request bodies from any CDN logs or external traces too.

Validate the complete configuration before reloading Caddy. Rebuilding the
console containers alone leaves the host's Caddy configuration unchanged.

```sh
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile &&
  caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

To test the repository configuration locally, set `TEST_CADDY_IMAGE` to the
name or ID of a locally available Caddy image with `sh` and `curl`, then run
`npx vitest run test/upstreams-caddy.test.ts`. The test uses dummy headers and
isolated containers to check successful forwarding and a failed upstream connection.
If the relay ran with unfiltered logs, restrict access to old logs and backups
and re-pair affected providers to rotate their credentials.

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

## Provider dashboard (admin only)

The console has an admin-only **Providers** page at `/admin/providers` for the
upstream providers kineticRouter buys from: their prices, the real cost of
their balance, the margin on each group and model, health, and errors. See
[the provider dashboard notes](../docs/providers.md).

It is off by default. While `UPSTREAMS_ENABLED=false`, the sidebar entry is
hidden and every route under `/portal/v1/admin/upstreams` answers 404.

To try it in demo mode, which shows sample data only and contacts no provider,
set these in `deploy/.env`:

```sh
UPSTREAMS_ENABLED=true
UPSTREAMS_MODE=demo
```

Then run the `up -d` command from step 3 again, so the BFF is recreated with
the new values. Sign in as an active administrator and open **Providers**. The
page says it is showing sample data. Changes made there are only simulated, in
the BFF's memory, and are gone after a restart.

Real data (`UPSTREAMS_MODE=live`) reads the real providers and your Sub2API.
With `ENABLE_UPSTREAM_WRITES=false` (the default) it changes nothing: the
server refuses every change with 403 `UPSTREAM_WRITES_OFF`. It needs
`UPSTREAMS_ENCRYPTION_KEY` (`openssl rand -base64 48`, different from
`SESSION_ENCRYPTION_KEY`, and backed up), or the BFF refuses to start, and a
PostgreSQL database (`UPSTREAMS_DATABASE_URL`, else the support, Playground or
analytics database). Turn ops monitoring on and accept the compliance notice on
your Sub2API first. The full list is in
[the provider dashboard notes](../docs/providers.md#before-turning-live-mode-on).

Real changes need both `UPSTREAMS_MODE=live` and `ENABLE_UPSTREAM_WRITES=true`.
Turn them on only for the trials in
[the provider dashboard notes](../docs/providers.md#trials), with these set
(all optional, all commented out in `deploy/.env.example`):

- `UPSTREAMS_WRITE_ALLOW`: a typed allow-list, `group:<id>,account:<id>,provider:<id>`.
  A change may touch nothing else. A bare id stops the BFF from starting.
- `UPSTREAMS_WRITE_KINDS`: the kinds sent (`accounts_route`, `model_routing`,
  `setup`, `price_test`); unset means all four.
- `UPSTREAMS_WRITE_PLATFORMS`: the panel types set-ups and tests may change
  (`sub2api`, `newapi`, `oneapi`); unset means all three.

Undo and Clean up are never refused by the kinds or panel types. Demo mode
never sends a change anywhere, whatever the writes switch says.

### Optional: let the dashboard run by itself

In live mode the dashboard can do its routine work without anyone having the
page open. Both switches are off by default and commented out in
`deploy/.env.example`:

- `UPSTREAMS_BACKGROUND=true`: providers sync every 30 minutes (2 at a time),
  each provider's addresses get a free quick test every 6 hours, and old data
  is cleared out every 6 hours. It never makes a paid test, and never signs in
  to a panel whose login was refused. It is ignored in demo mode and while the
  dashboard is off. With `ENABLE_UPSTREAM_WRITES=true` it also runs the daily
  model discovery (`UPSTREAMS_FIND_MODELS_DAILY`, on unless set to `false`): once
  a day, each Sub2API provider's groups that its panel names no model in are
  asked which models they serve, with a temporary key per group (the smallest
  spending cap, deleted straight after, no paid request), each run logged in
  the change log. That is the only change and the only keys it makes.
- `SUB2API_ADMIN_API_KEY=adm_sc_...`: with the switch above, your Sub2API's
  traffic and errors are read every minute. Without it, they are read only
  while an admin has the dashboard open.

To make the key, create a **scoped, read-only admin key** in your Sub2API's
admin settings (it starts with `adm_sc_`). It must be able to read requests
(`admin/usage`) and the ops error lists (`admin/ops/*`), and that key's admin
must have accepted the compliance notice, or Sub2API answers 423. The dashboard
uses it only for those three reads, never for a change, and never logs it. The
BFF refuses to start with a key that does not start with `adm_sc_`, unless
`SUB2API_ADMIN_API_KEY_FULL_ACCESS=true`.

Only one BFF does the background work at a time (a PostgreSQL lock), so a
rolling deploy or a second BFF on the same database does not run it twice. It
uses one extra database connection. `/readyz` does not depend on it. The
Providers page says whether it is on, and **Needs attention** says when it
stops or when reading your Sub2API fails. More in
[the provider dashboard notes](../docs/providers.md#background-work).
