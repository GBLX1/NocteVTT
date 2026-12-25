import http from 'node:http';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { attachRealtime } from './realtime.js';

export async function startServer(overrides = {}) {
  const config = loadConfig(overrides);
  const db = openDb(config.dbPath);
  const bus = new EventEmitter();
  const app = createApp({ db, config, bus });
  const server = http.createServer(app);
  const realtime = attachRealtime(server, { db, config, bus });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, resolve);
  });

  return {
    port: server.address().port,
    config,
    db,
    async close() {
      realtime.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

// Run directly: `npm start`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const srv = await startServer();
  console.log(`NocteVTT server listening on port ${srv.port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      console.log(`${signal} received, saving and shutting down...`);
      await srv.close();
      process.exit(0);
    });
  }
}
