'use strict';

// SQLite 只允许一个写入者。存档的大事务在工作线程运行，主线程的短写入等它结束。
class DatabaseWriteGate {
  constructor(db) {
    this.db = db;
    this.pending = null;
  }

  get busy() { return this.pending !== null; }

  async whenIdle(write) {
    while (this.pending) await this.pending;
    return write();
  }

  async exclusive(write) {
    return this.whenIdle(async () => {
      let release;
      this.pending = new Promise((resolve) => { release = resolve; });
      try {
        // 即使有遗漏的写入入口，也让它报忙，别在接请求的线程里等 SQLite 锁。
        this.db.exec('PRAGMA busy_timeout = 0');
        return await write();
      } finally {
        try { this.db.exec('PRAGMA busy_timeout = 5000'); }
        finally {
          this.pending = null;
          release();
        }
      }
    });
  }
}

module.exports = { DatabaseWriteGate };
