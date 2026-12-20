import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { closeSupportImages } from './support-images.js';

const { app, store, analytics, vision, playground, playgroundSettings, websiteSettings, playgroundIntroduction, conversations, authFlows, supportStore, supportRealtime, upstreams } = createApp();
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  logger.info({ host: config.host, port: info.port, upstream: config.sub2apiBaseUrl }, 'kineticRouter portal BFF listening');
});

// Chats a customer deleted are erased once their retention period has passed.
const sweepChats = () => {
  void conversations.sweep()
    .then(removed => { if (removed.deleted || removed.empty) logger.info(removed, 'Removed chats past their retention period'); })
    .catch(() => { /* The store has already recorded the cause. */ });
};
const firstSweep = setTimeout(sweepChats, 60_000);
const sweeper = setInterval(sweepChats, 6 * 60 * 60 * 1000);
firstSweep.unref();
sweeper.unref();
upstreams.startBackground();

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'Stopping portal BFF');
  clearTimeout(firstSweep);
  clearInterval(sweeper);
  const background = upstreams.stopBackground();
  // Bounds the wait below; the container's stop grace period is longer than this.
  setTimeout(() => process.exit(1), 15_000).unref();
  // A provider-dashboard change in flight records its step as soon as its request returns, and starts no other.
  const draining = upstreams.drain().catch(() => undefined);
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  // Event streams and Playground replies never end on their own. End them, and let
  // each running reply store its final state instead of leaving its chat locked.
  closeSupportImages();
  await Promise.allSettled([vision.close(), supportRealtime.close(), playground.drain(), draining, background]);
  // A finished response leaves its keep-alive socket open, which would hold the close.
  const idle = setInterval(() => (server as Server).closeIdleConnections?.(), 250);
  await closed;
  clearInterval(idle);
  await Promise.allSettled([store.close(), analytics.close(), playgroundSettings.close(), websiteSettings.close(), playgroundIntroduction.close(), conversations.close(), authFlows.close(), supportStore.close(), upstreams.close()]);
  process.exit(0);
};

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
