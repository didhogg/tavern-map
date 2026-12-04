'use strict';

const { prepareConfig, readConfig } = require('./config');
const { BridgeV2 } = require('./v2/bridge');
const { createServer } = require('./v2/server');

function main() {
  const config = readConfig();
  const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
  const bridge = new BridgeV2(config, { log });
  const server = createServer(config, bridge, { bootId: process.env.HOI4_BRIDGE_BOOT_ID, log: (msg) => log(`http ${msg}`) });

  server.on('error', (err) => {
    log(`server error: ${err.message}`);
    process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
  let stopping = false;
  server.listen(config.port, config.host, () => {
    // If two launchers start the same profile, only the listener can create its token.
    try {
      prepareConfig(config);
    } catch (error) {
      log('无法准备桥接配置：' + error.message);
      process.exitCode = 1;
      shutdown();
      return;
    }
    log(`v2 listening on http://${config.host}:${config.port}`);
    log(`token file: ${config.tokenFile} (never printed)`);
    log(`data dir: ${config.dataDir}`);
    log(`save dir: ${config.saveDir}`);
    log(`game log: ${config.logFile}`);
    setImmediate(() => {
      if (!stopping) bridge.start().catch((e) => log(`v2 bridge start failed: ${e.stack || e.message}`));
    });
  });

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log('shutting down v2');
    try {
      clearInterval(bridge.playsetTimer);
      bridge.playsetTimer = null;
      if (bridge.saveWatcher) bridge.saveWatcher.stop();
      if (bridge.logWatcher) bridge.logWatcher.stop();
      bridge.mapBuilder?.cancel('shutdown');
      bridge.mapLocator.reset();
      bridge.warmJobs.clear();
      bridge.authorObservations?.stop();
      bridge.changeReader?.stop();
      if (bridge.db) bridge.db.close();
    } catch {
      // ignore
    }
    const code = process.exitCode || 0;
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  if (process.connected) {
    process.on('message', (message) => { if (message === 'hoi4-bridge:shutdown') shutdown(); });
    process.once('disconnect', shutdown);
  }
}

main();
