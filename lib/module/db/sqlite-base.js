import sqlite3 from 'sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import Version from '../utils/diagnostics/Version.js';
/**
 * 各 sqlite 持久层共享的连接与查询基类。
 * 报错前缀按子类名派生（`BilibiliDBBase` -> `[BilibiliDB]`），不额外增加构造参数。
 */
export class SqliteDBBase {
    static dbFileName;
    db = null;
    dbPath;
    /**
     * @param [dataPath] 数据目录，缺省时使用插件根目录下的 `data`
     */
    constructor(dataPath) {
        const ctor = this.constructor;
        this.dbPath = path.join(dataPath ?? path.join(Version.pluginPath, 'data'), ctor.dbFileName);
    }
    get logPrefix() {
        return `[${this.constructor.name.replace(/Base$/, '')}]`;
    }
    async openDatabase() {
        await fs.promises.mkdir(path.dirname(this.dbPath), { recursive: true });
        this.db = new sqlite3.Database(this.dbPath);
    }
    /**
     * 关闭连接，幂等。热重载换代前由 `db:connections` disposer 调用。
     *
     * 先摘 `this.db` 再 close：close 是异步的，这期间进来的查询要走包装器的 null 守卫
     * 快速失败，而不是排到一个正在关的句柄上。
     * @returns close 回调报错（未完成语句会给 SQLITE_BUSY）时 reject，不吞 —— 吞掉等于把没释放的文件锁藏起来
     */
    async close() {
        const db = this.db;
        if (!db)
            return;
        this.db = null;
        await new Promise((resolve, reject) => {
            db.close((err) => {
                if (err) {
                    reject(err);
                }
                else {
                    resolve();
                }
            });
        });
    }
    runQuery(sql, params = []) {
        return new Promise((resolve, reject) => {
            // 没有这道守卫，`this.db?.run(...)` 在连接关闭后不调 run，回调永不触发，Promise 永久挂起
            if (!this.db) {
                reject(new Error(`${this.logPrefix} 数据库连接已关闭或尚未初始化，查询被拒绝`));
                return;
            }
            this.db.run(sql, params, function (err) {
                if (err) {
                    reject(err);
                }
                else {
                    resolve({ lastID: this.lastID, changes: this.changes });
                }
            });
        });
    }
    getQuery(sql, params = []) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error(`${this.logPrefix} 数据库连接已关闭或尚未初始化，查询被拒绝`));
                return;
            }
            this.db.get(sql, params, (err, row) => {
                if (err) {
                    reject(err);
                }
                else {
                    resolve(row);
                }
            });
        });
    }
    allQuery(sql, params = []) {
        return new Promise((resolve, reject) => {
            if (!this.db) {
                reject(new Error(`${this.logPrefix} 数据库连接已关闭或尚未初始化，查询被拒绝`));
                return;
            }
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                }
                else {
                    resolve(rows);
                }
            });
        });
    }
}
