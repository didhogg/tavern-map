'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { loadGuiGraph } = require('./guiGraph');

const { playset, config } = workerData;
playset.contentKey = () => playset.key;
const result = loadGuiGraph(playset, config, (line) => parentPort.postMessage({ line }));
parentPort.postMessage({ result });
