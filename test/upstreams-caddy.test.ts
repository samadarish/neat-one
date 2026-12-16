import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { PROVIDER_RELAY_PAIRING_HEADERS, PROVIDER_RELAY_PREFIX } from '../packages/portal-contract/src/upstreams';

const config = readFileSync(new URL('../deploy/caddy/console.kineticrouter.com.caddy', import.meta.url), 'utf8').replaceAll('\r', '');
const site = 'console.kineticrouter.com {';
const { secret, provider } = PROVIDER_RELAY_PAIRING_HEADERS;

it('filters the extension pairing headers in both Caddy loggers', () => {
  const [global, consoleSite] = config.split(site);
  expect(global).toContain('log default {');
  for (const name of [secret, provider]) {
    const canonical = name.replace(/(^|-)[a-z]/g, part => part.toUpperCase());
    for (const block of [global, consoleSite]) {
      expect(block).toContain(`request>headers>${canonical} delete`);
    }
  }
});

// Optional integration check with a local Caddy image. No published ports, host mounts or network.
const image = process.env.TEST_CADDY_IMAGE;
it.skipIf(!image).each([200, 502])('keeps pairing data out of access and runtime logs for a %i response', status => {
  const endpoint = `${PROVIDER_RELAY_PREFIX}result`;
  const upstream = status === 502 ? '' : `
http://127.0.0.1:3101 {
  @paired {
    header ${secret} sample-pairing-marker
    header ${provider} sample-provider-marker
  }
  respond @paired 200
  respond 403
}`;
  const script = `set -eu
mkdir -p /var/log/caddy
cat > /tmp/Caddyfile <<'END'
${config.replace(site, 'http://127.0.0.1:18100 {')}
${upstream}
END
caddy start --config /tmp/Caddyfile > /tmp/runtime.log 2>&1 || { cat /tmp/runtime.log; exit 1; }
curl -sS --max-time 5 -o /dev/null -w '%{http_code}\\n' -d '{}' \\
  -H '${secret.toUpperCase()}: sample-pairing-marker' -H '${provider}: sample-provider-marker' \\
  -H 'X-Check: diagnostic-marker' http://127.0.0.1:18100${endpoint}
caddy stop >> /tmp/runtime.log 2>&1
cat /var/log/caddy/console.kineticrouter.com.log /tmp/runtime.log
`;
  const result = spawnSync('docker', ['run', '--pull=never', '--rm', '--network', 'none', '-i', image!, 'sh', '-s'],
    { input: script, encoding: 'utf8', timeout: 20_000 });
  expect(result.status, result.error?.message ?? result.stderr + result.stdout).toBe(0);
  const [code, access, ...runtime] = result.stdout.trim().split('\n');
  expect(code).toBe(String(status));
  expect(JSON.parse(access!)).toMatchObject({ status, request: { uri: endpoint } });
  expect(access).toContain('diagnostic-marker');
  if (status === 502) expect(runtime.join('\n')).toContain('http.log.error');
  expect(result.stdout + result.stderr).not.toMatch(/sample-(pairing|provider)-marker/);
}, 25_000);
