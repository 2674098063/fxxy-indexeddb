/**
 * IndexedDB 操作工具类（支持动态升级 stores）
 *
 * 提供增删改查及数据库结构升级能力，主要特性：
 *  - Promise 化的 API，支持 async/await
 *  - 支持动态创建/升级对象存储（objectStore）与索引
 *  - 支持跨标签页版本冲突自动让出连接（onversionchange）
 *  - 支持空闲自动关闭连接（idleTimeout），降低长期空闲占用的资源
 *
 * @example 基础用法
 *   const helper = new IndexedDBHelper('appDB', 1, {
 *     users: {
 *       keyPath: 'id',
 *       autoIncrement: true,
 *       indexes: [
 *         { name: 'idx_name', keyPath: 'name', options: { unique: false } },
 *         { name: 'idx_email', keyPath: 'email', options: { unique: true } }
 *       ]
 *     }
 *   }, { idleTimeout: 10 * 60 * 1000 });
 *
 *   await helper.openDB();
 *   const id = await helper.add('users', { name: 'Tom', email: 'tom@x.com' });
 *   const tom = await helper.get('users', id);
 *   const all = await helper.getAll('users');
 *   await helper.put('users', { id, name: 'Tom2', email: 'tom@x.com' });
 *   await helper.delete('users', id);
 *   await helper.closeDB();
 */
class IndexedDBHelper {
    /**
     * 构造函数
     * @param {string} dbName 数据库名称（同源下唯一标识一个 IndexedDB 数据库）
     * @param {number} version 数据库版本（必须为正整数；版本号只能递增，回退会抛错）
     * @param {Object} stores 初始对象存储配置，键为 storeName，值为该 store 的配置
     * @param {string} [stores.<storeName>.keyPath] 对象存储主键路径，如 'id'
     * @param {boolean} [stores.<storeName>.autoIncrement=false] 是否自增主键
     * @param {Array<{name:string,keyPath:string,options?:Object}>} [stores.<storeName>.indexes] 索引列表
     * @param {Object} [options] 其他选项
     * @param {number} [options.idleTimeout=1800000] 空闲自动关闭连接时长（毫秒，默认 30 分钟；
     *   传 0 表示不启用；每次 CRUD 操作都会重置计时器）
     *
     * @example 创建实例
     *   // 1) 默认 30 分钟空闲关闭
     *   const h1 = new IndexedDBHelper('appDB', 1, { users: { keyPath: 'id' } });
     *
     *   // 2) 自定义 10 分钟空闲关闭
     *   const h2 = new IndexedDBHelper('appDB', 1, { users: { keyPath: 'id' } },
     *     { idleTimeout: 10 * 60 * 1000 });
     *
     *   // 3) 禁用空闲自动关闭（常驻连接）
     *   const h3 = new IndexedDBHelper('appDB', 1, { users: { keyPath: 'id' } },
     *     { idleTimeout: 0 });
     */
    constructor(dbName, version, stores = {}, options = {}) {
        this.dbName = dbName;
        this.version = parseInt(version, 10) || 1;
        this.stores = stores; // 当前 stores 配置（仅内存，结构变更需通过 upgradeDB 生效）
        this.db = null;       // 数据库连接实例（IDBDatabase | null）
        // 空闲自动关闭时长（毫秒）：未传时默认 30 分钟，显式传 0 表示不启用
        this.idleTimeout = options.idleTimeout === undefined
            ? 30 * 60 * 1000
            : (parseInt(options.idleTimeout, 10) || 0);
        this._idleTimer = null; // 空闲计时器句柄（setTimeout 返回值）
    }

    /**
     * 更新 stores 配置（仅更新内存，不触发结构变更）
     *
     * 说明：若需要让新配置在数据库中真正生效（创建新 store / 索引），
     * 必须再调用 upgradeDB(newVersion) 触发 onupgradeneeded。
     *
     * @param {Object} newStores 新的 stores 配置，结构同构造函数的 stores 参数
     * @example
     *   helper.setStores({
     *     users: { keyPath: 'id', indexes: [{ name: 'idx_name', keyPath: 'name' }] },
     *     logs:  { keyPath: 'id', autoIncrement: true }
     *   });
     *   await helper.upgradeDB(2); // 升级版本让新配置生效
     */
    setStores(newStores) {
        this.stores = newStores;
    }

    /**
     * 打开数据库连接（如果已打开则直接返回）
     *
     * 内部行为：
     *  - 若版本号高于磁盘上的版本，触发 onupgradeneeded，按 this.stores 创建缺失的 store / 索引
     *  - 监听 onversionchange：其他标签页要求升级时，主动关闭本连接，避免阻塞升级
     *  - 连接成功后启动空闲关闭计时器（若 idleTimeout > 0）
     *
     * @returns {Promise<IDBDatabase>} 返回 IDBDatabase 实例
     * @throws {Error} 数据库打开失败（如版本回退、用户拒绝访问等）
     *
     * @example
     *   const db = await helper.openDB();
     */
    async openDB() {
        if (this.db) return this.db;

        return new Promise((resolve, reject) => {
            const request = indexedDB.open(this.dbName, this.version);

            request.onerror = () => {
                reject(new Error(`数据库打开失败: ${request.error?.message}`));
            };

            request.onsuccess = () => {
                this.db = request.result;
                // 其他标签页触发版本升级时，主动关闭连接，避免阻塞升级
                this.db.onversionchange = () => {
                    this._clearIdleTimer();
                    this.db.close();
                    this.db = null;
                };
                this._scheduleIdleClose();
                resolve(this.db);
            };

            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                const transaction = event.target.transaction;

                // 根据当前 stores 配置创建缺失的存储和索引
                for (const [storeName, storeConfig] of Object.entries(this.stores)) {
                    let store;
                    // 如果对象存储不存在，则创建
                    if (!db.objectStoreNames.contains(storeName)) {
                        const options = {
                            keyPath: storeConfig.keyPath,
                            autoIncrement: storeConfig.autoIncrement || false
                        };
                        store = db.createObjectStore(storeName, options);
                    } else {
                        // 对象存储已存在，获取它
                        store = transaction.objectStore(storeName);
                    }

                    // 创建缺失的索引（不会修改或删除已有索引）
                    if (storeConfig.indexes && Array.isArray(storeConfig.indexes)) {
                        storeConfig.indexes.forEach(indexConfig => {
                            if (!store.indexNames.contains(indexConfig.name)) {
                                store.createIndex(
                                    indexConfig.name,
                                    indexConfig.keyPath,
                                    indexConfig.options || {}
                                );
                            }
                        });
                    }
                }
                // 注意：此处不会删除多余的存储或索引，确保数据安全
            };
        });
    }

    /**
     * 关闭数据库连接并清理空闲计时器
     *
     * 幂等操作：重复调用安全；未打开连接时调用也不会报错。
     * 关闭后再次执行 CRUD 会自动重新打开（通过 _ensureOpen）。
     *
     * @example
     *   await helper.closeDB();
     */
    closeDB() {
        this._clearIdleTimer();
        if (this.db) {
            this.db.close();
            this.db = null;
        }
    }

    /**
     * 升级数据库到新版本，并应用新的 stores 配置
     *
     * 内部流程：closeDB → 更新 stores / version → openDB（触发 onupgradeneeded）。
     *
     * @param {number} newVersion 新版本号（必须大于当前版本 this.version）
     * @param {Object} [newStores] 新的 stores 配置；不传则沿用当前 this.stores
     * @returns {Promise<void>}
     * @throws {Error} 新版本号不大于当前版本时抛错
     *
     * @example 新增一个 store
     *   await helper.upgradeDB(2, {
     *     users: { keyPath: 'id' },
     *     logs:  { keyPath: 'id', autoIncrement: true }   // 新增
     *   });
     */
    async upgradeDB(newVersion, newStores = null) {
        if (newVersion <= this.version) {
            throw new Error(`新版本号 ${newVersion} 必须大于当前版本 ${this.version}`);
        }

        // 关闭现有连接
        this.closeDB();

        // 更新 stores 配置（如果提供了新配置）
        if (newStores) {
            this.stores = newStores;
        }

        // 更新版本号
        this.version = newVersion;

        // 重新打开数据库，触发 onupgradeneeded
        await this.openDB();
    }

    /**
     * 取消空闲关闭计时器（仅清理，不关闭连接）
     * @private
     */
    _clearIdleTimer() {
        if (this._idleTimer) {
            clearTimeout(this._idleTimer);
            this._idleTimer = null;
        }
    }

    /**
     * 重新调度空闲自动关闭计时器（每次操作完成后调用）
     *
     * 行为：
     *  - 先清除旧计时器，避免叠加多个定时器
     *  - 仅当 idleTimeout > 0 且连接存活时启动新定时器
     *  - 到点后调用 closeDB() 关闭连接并清理自身
     *
     * @private
     */
    _scheduleIdleClose() {
        this._clearIdleTimer();
        if (this.idleTimeout > 0 && this.db) {
            this._idleTimer = setTimeout(() => {
                this.closeDB();
            }, this.idleTimeout);
        }
    }

    /**
     * 确保数据库已打开（懒打开）
     *
     * 若连接未建立，自动调用 openDB()；已建立则直接返回。
     * 所有 CRUD 方法都通过本方法保证连接可用，调用方无需手动 openDB。
     *
     * @private
     * @returns {Promise<IDBDatabase>}
     */
    async _ensureOpen() {
        if (!this.db) {
            await this.openDB();
        }
        return this.db;
    }

    /**
     * 执行事务操作（所有 CRUD 的统一入口）
     *
     * 内部流程：
     *  1. _ensureOpen 保证连接可用
     *  2. 开启指定 storeName 与 mode 的事务
     *  3. 执行 callback(store)，callback 应返回 Promise 或同步值
     *  4. 监听 transaction 的 error/abort，转换为 reject
     *  5. 无论 resolve 还是 reject，都重新调度空闲关闭计时器
     *
     * @private
     * @param {string} storeName 目标对象存储名
     * @param {(store: IDBObjectStore) => Promise<any>|any} callback 业务回调，接收 store
     * @param {'readonly'|'readwrite'} [mode='readonly'] 事务模式
     * @returns {Promise<any>} callback 的返回值
     *
     * @example 内部用法
     *   return this._execute('users', (store) => {
     *     return new Promise((resolve, reject) => {
     *       const req = store.get(key);
     *       req.onsuccess = () => resolve(req.result);
     *       req.onerror = () => reject(req.error);
     *     });
     *   });
     */
    async _execute(storeName, callback, mode = 'readonly') {
        const db = await this._ensureOpen();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(storeName, mode);
            const store = transaction.objectStore(storeName);

            transaction.onerror = () => {
                this._scheduleIdleClose();
                reject(new Error(`事务失败: ${transaction.error?.message}`));
            };
            transaction.onabort = () => {
                this._scheduleIdleClose();
                reject(new Error('事务已中止'));
            };

            try {
                Promise.resolve(callback(store)).then(
                    (res) => {
                        this._scheduleIdleClose();
                        resolve(res);
                    },
                    (err) => {
                        this._scheduleIdleClose();
                        reject(err);
                    }
                );
            } catch (err) {
                this._scheduleIdleClose();
                reject(err);
            }
        });
    }

    // ==================== 基础 CRUD ====================

    /**
     * 新增一条记录（主键冲突会失败）
     *
     * @param {string} storeName 对象存储名
     * @param {Object} data 待插入的记录（若 autoIncrement=true 则无需提供主键）
     * @returns {Promise<any>} 新记录的主键值
     * @throws {Error} 主键已存在或约束冲突时 reject
     *
     * @example
     *   const id = await helper.add('users', { name: 'Tom', age: 20 });
     */
    async add(storeName, data) {
        return this._execute(storeName, (store) => {
            return new Promise((resolve, reject) => {
                const request = store.add(data);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        }, 'readwrite');
    }

    /**
     * 新增或更新一条记录（存在则覆盖）
     *
     * @param {string} storeName 对象存储名
     * @param {Object} data 记录（必须包含主键，除非 autoIncrement）
     * @returns {Promise<any>} 记录的主键值
     *
     * @example
     *   await helper.put('users', { id: 1, name: 'Tom2', age: 21 });
     */
    async put(storeName, data) {
        return this._execute(storeName, (store) => {
            return new Promise((resolve, reject) => {
                const request = store.put(data);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        }, 'readwrite');
    }

    /**
     * 按主键获取单条记录
     *
     * @param {string} storeName 对象存储名
     * @param {any} key 主键值（可以是数字、字符串、Date 或数组键）
     * @returns {Promise<any>} 记录对象；未命中时 resolve(undefined)
     *
     * @example
     *   const user = await helper.get('users', 1);
     *   if (!user) console.log('not found');
     */
    async get(storeName, key) {
        return this._execute(storeName, (store) => {
            return new Promise((resolve, reject) => {
                const request = store.get(key);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        });
    }

    /**
     * 获取 store 内全部记录
     *
     * @param {string} storeName 对象存储名
     * @returns {Promise<Array>} 记录数组；空 store 返回 []
     *
     * @example
     *   const all = await helper.getAll('users');
     */
    async getAll(storeName) {
        return this._execute(storeName, (store) => {
            return new Promise((resolve, reject) => {
                const request = store.getAll();
                request.onsuccess = () => resolve(request.result || []);
                request.onerror = () => reject(request.error);
            });
        });
    }

    /**
     * 按主键删除一条记录
     *
     * @param {string} storeName 对象存储名
     * @param {any} key 主键值
     * @returns {Promise<void>} 主键不存在时也会 resolve（语义同 Set.delete）
     *
     * @example
     *   await helper.delete('users', 1);
     */
    async delete(storeName, key) {
        return this._execute(storeName, (store) => {
            return new Promise((resolve, reject) => {
                const request = store.delete(key);
                request.onsuccess = () => resolve();
                request.onerror = () => reject(request.error);
            });
        }, 'readwrite');
    }

    /**
     * 清空 store 内全部记录（保留 store 结构与索引）
     *
     * @param {string} storeName 对象存储名
     * @returns {Promise<void>}
     *
     * @example
     *   await helper.clear('users');
     */
    async clear(storeName) {
        return this._execute(storeName, (store) => {
            return new Promise((resolve, reject) => {
                const request = store.clear();
                request.onsuccess = () => resolve();
                request.onerror = () => reject(request.error);
            });
        }, 'readwrite');
    }

    // ==================== 索引查询 ====================

    /**
     * 通过索引查询记录，支持范围与数量限制
     *
     * @param {string} storeName 对象存储名
     * @param {string} indexName 索引名（必须在 stores 配置中已创建）
     * @param {IDBKeyRange|null} [range=null] 键范围，传 null 表示全量遍历
     *   常用：IDBKeyRange.only(v) / bound(lower, upper) / lowerBound(v) / upperBound(v)
     * @param {number|null} [limit=null] 最大返回条数；null 表示不限制
     * @returns {Promise<Array>} 命中记录数组
     *
     * @example 1) 查询 age >= 18 的前 10 条
     *   const adults = await helper.queryByIndex(
     *     'users', 'idx_age',
     *     IDBKeyRange.lowerBound(18),
     *     10
     *   );
     *
     * @example 2) 查询 name == 'Tom' 的所有记录
     *   const toms = await helper.queryByIndex('users', 'idx_name', IDBKeyRange.only('Tom'));
     */
    async queryByIndex(storeName, indexName, range = null, limit = null) {
        return this._execute(storeName, (store) => {
            return new Promise((resolve, reject) => {
                const index = store.index(indexName);
                const results = [];
                const cursorRequest = index.openCursor(range);

                cursorRequest.onsuccess = (event) => {
                    const cursor = event.target.result;
                    if (cursor) {
                        results.push(cursor.value);
                        if (limit && results.length >= limit) {
                            resolve(results);
                        } else {
                            cursor.continue();
                        }
                    } else {
                        resolve(results);
                    }
                };
                cursorRequest.onerror = () => reject(cursorRequest.error);
            });
        });
    }

    // ==================== 批量操作 ====================

    /**
     * 批量新增/更新记录（单事务，任一失败则整体 reject）
     *
     * @param {string} storeName 对象存储名
     * @param {Array<Object>} items 记录数组
     * @param {boolean} [isPut=true] true=put（存在则覆盖）；false=add（主键冲突会失败）
     * @returns {Promise<Array>} 与 items 同序的主键数组；items 为空时返回 []
     *
     * @example 1) 批量 put
     *   const keys = await helper.bulkSave('users', [
     *     { id: 1, name: 'A' },
     *     { id: 2, name: 'B' }
     *   ]);
     *   // keys => [1, 2]
     *
     * @example 2) 批量 add（自增主键）
     *   const ids = await helper.bulkSave('logs', [
     *     { msg: 'a' }, { msg: 'b' }
     *   ], false);
     */
    async bulkSave(storeName, items, isPut = true) {
        return this._execute(storeName, (store) => {
            return new Promise((resolve, reject) => {
                const keys = [];
                let completed = 0;
                const total = items.length;

                if (total === 0) {
                    resolve(keys);
                    return;
                }

                items.forEach((item, index) => {
                    const request = isPut ? store.put(item) : store.add(item);
                    request.onsuccess = () => {
                        keys[index] = request.result;
                        completed++;
                        if (completed === total) resolve(keys);
                    };
                    request.onerror = () => reject(request.error);
                });
            });
        }, 'readwrite');
    }
}

// 模块导出：同时兼容 CommonJS（Node）与浏览器全局环境
if (typeof module !== 'undefined' && module.exports) {
    module.exports = IndexedDBHelper;
} else {
    window.IndexedDBHelper = IndexedDBHelper;
}