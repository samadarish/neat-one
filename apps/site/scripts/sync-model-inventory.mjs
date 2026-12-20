import { readFile, writeFile } from 'node:fs/promises';
import { documentationRouteStatus } from './provider-availability.mjs';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('data/reference-manifest.json', root), 'utf8'));
const status = JSON.parse(await readFile(new URL('data/documentation-status.json', root), 'utf8'));
const origin = 'https://kineticrouter.com';
const policy = `The Models and Pricing pages show the last published group prices in balance credits per million tokens or per request. Group multipliers are included. See https://console.kineticrouter.com/portal/v1/public/model-catalog for the current public model IDs, groups, tiers and publication time. Private and subscription groups require an eligible signed-in account.

Use the exact model ID listed for your API key. The OpenAI-compatible base URLs are https://api.kineticrouter.com/v1 and https://cdn-api.kineticrouter.com/v1. Check Usage in the customer console for billed charges.`;
const primary = ['/', '/models', '/pricing', '/docs', '/quickstart'].map((path) => `- ${origin}${path}`).join('\n');
const availableDocs = manifest.docsRoutes.filter((route) => documentationRouteStatus(route, status) !== 'planned');
const pendingDocs = manifest.docsRoutes.filter((route) => documentationRouteStatus(route, status) === 'planned');
const files = {
  'llms.txt': `# kineticRouter\n\n> Public documentation and model pricing index.\n\n## Catalog and availability\n\n${policy}\n\n## Primary pages\n\n${primary}\n- Customer console: https://console.kineticrouter.com/sign-in\n\n## API references\n\n- Chat completions: ${origin}/docs/api/openai/chat-completions\n- Responses: ${origin}/docs/api/openai/responses\n- Model discovery: ${origin}/docs/api/openai/models\n- SDK setup: ${origin}/docs/integrations/openai-sdk\n`,
  'llms-full.txt': `# kineticRouter — complete public documentation inventory\n\nCanonical site: ${origin}\nCustomer console: https://console.kineticrouter.com/sign-in\n\n## Interpretation\n\n${policy}\n\n## Main pages\n\n${primary}\n\n## Reference documentation\n\n${availableDocs.map((route) => `- ${origin}${route}`).join('\n')}\n\n## Pending platform references — noindex\n\n${pendingDocs.map((route) => `- ${origin}${route}`).join('\n')}\n\n## Crawler guidance\n\nUse canonical URLs and respect planned/noindex statuses. Model metadata does not establish a particular account's model access.\n`,
};
for (const [name, content] of Object.entries(files)) {
  const url = new URL(`public/${name}`, root);
  if (process.argv.includes('--check')) {
    if (await readFile(url, 'utf8') !== content) throw new Error(`${name} is stale. Run npm run sync:model-inventory -w @kineticrouter/site.`);
  } else await writeFile(url, content);
}
console.log(`${process.argv.includes('--check') ? 'Checked' : 'Updated'} documentation and catalog links.`);
