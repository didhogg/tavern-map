'use strict';

const { loadConfig } = require('./config');
const { Bridge } = require('./bridge');
const { createServer } = require('./server');

function main() {
  const config = loadConfig();
  const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
  const bridge = new Bridge(config, { log });
  const server = createServer(config, bridge, { log: (msg) => log(`http ${msg}`) });

  server.on('error', (err) => {
    log(`server error: ${err.message}`);
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => {
    log(`listening on http://${config.host}:${config.port}`);
    log(`token file: ${config.tokenFile} (never printed)`);
    log(`save dir: ${config.saveDir}`);
    log(`game log: ${config.logFile}`);
    // Build the indexes and start collectors after the socket is accepting.
    setImmediate(() => {
      bridge.start().catch((e) => {
        log(`bridge start failed: ${e.stack || e.message}`);
      });
    });
  });

  const shutdown = () => {
    log('shutting down');
    try {
      if (bridge.saveWatcher) bridge.saveWatcher.stop();
      if (bridge.logWatcher) bridge.logWatcher.stop();
      if (bridge.store) bridge.store.persistNow();
    } catch {
      // ignore
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
