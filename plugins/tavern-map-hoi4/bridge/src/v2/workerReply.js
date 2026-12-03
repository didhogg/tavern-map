'use strict';

function workerReply(worker, message) {
  return new Promise((resolve, reject) => {
    function finish(callback, value) {
      worker.off('message', reply);
      worker.off('error', fail);
      worker.off('exit', exit);
      callback(value);
    }
    const reply = (payload) => finish(resolve, payload);
    const fail = (error) => finish(reject, error);
    const exit = (code) => fail(new Error('工作线程提前退出，退出码 ' + code));
    worker.once('message', reply);
    worker.once('error', fail);
    worker.once('exit', exit);
    try { worker.postMessage(message); } catch (error) { fail(error); }
  });
}

module.exports = { workerReply };
