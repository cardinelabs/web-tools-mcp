// Cardine Labs Website Checks: an MCP server that runs on Apify in Standby mode and exposes
// eight Cardine Labs actors as tools. Clients connect to <standby-url>/mcp with their Apify token;
// every run happens in the caller's own Apify account.
import { createServer } from 'node:http';
import { Actor } from 'apify';
import { TOOLS } from './tools.ts';
import { INFO, VERSION, createRequestHandler, type GatewayDeps } from './gateway.ts';

export { VERSION };

await Actor.init();

const deps: GatewayDeps = {
  startRun: (actor, input, options) => Actor.start(actor, input, options),
  waitForFinish: (runId, options) => Actor.apifyClient.run(runId).waitForFinish(options),
  getRun: (runId) => Actor.apifyClient.run(runId).get(),
  abortRun: (runId) => Actor.apifyClient.run(runId).abort(),
  listItems: (datasetId, options) => Actor.apifyClient.dataset(datasetId).listItems(options),
  getSummary: async (storeId, key) => (await Actor.apifyClient.keyValueStore(storeId).getRecord(key))?.value ?? null,
  charge: (options) => Actor.charge(options),
  logWarn: (message) => console.warn(message),
};

if (process.env.APIFY_META_ORIGIN !== 'STANDBY') {
  // Normal run (for example Apify's daily test): describe the tools and exit without charging.
  for (const t of TOOLS) await Actor.pushData({ tool: t.name, title: t.title, actor: t.actor, description: t.description });
  console.log(INFO);
  await Actor.exit();
} else {
  const port = Number(process.env.ACTOR_WEB_SERVER_PORT ?? process.env.APIFY_CONTAINER_PORT ?? 3000);
  createServer(createRequestHandler(deps)).listen(port, () => console.log(`${INFO} Listening on ${port}.`));
}
