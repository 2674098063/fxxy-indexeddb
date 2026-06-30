'use strict';

/**
 * 零依赖构建脚本（仅使用 Node 内置模块，兼容任意 Node 版本）
 *
 * 功能：
 *   1. 生成 dist/index.mjs      —— ESM 格式，供打包工具（Webpack/Vite/Rollup）使用
 *   2. 生成 dist/index.min.js   —— IIFE 压缩版，供浏览器 <script> 直接引入
 *
 * 用法：
 *   node build.js              # 构建全部
 *   node build.js esm          # 仅构建 ESM
 *   node build.js min          # 仅构建压缩版
 *   node build.js watch        # 监听源文件变化
 */

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'index.js');
const DIST_DIR = path.join(ROOT, 'dist');
const ESM_OUT = path.join(DIST_DIR, 'index.mjs');
const MIN_OUT = path.join(DIST_DIR, 'index.min.js');

// 源码末尾 UMD 导出块的正则（兼容 CRLF/LF 换行）
const UMD_EXPORT_RE = /\/\/\s*模块导出：同时兼容 CommonJS（Node）与浏览器全局环境[\s\S]*?window\.IndexedDBHelper\s*=\s*IndexedDBHelper;\s*\}/;

// ============ 工具函数 ============

function ensureDir(dir) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

function readFile(filePath) {
    return fs.readFileSync(filePath, 'utf8');
}

function writeFile(filePath, content) {
    ensureDir(path.dirname(filePath));
    fs.writeFileSync(filePath, content, 'utf8');
    const size = Buffer.byteLength(content, 'utf8');
    console.log(`  ${path.relative(ROOT, filePath)}  ${(size / 1024).toFixed(1)}kb`);
}

function fileStat(filePath) {
    return fs.statSync(filePath).size;
}

// ============ 构建：ESM ============

/**
 * 生成 ESM 产物：
 *   - 将 UMD 导出块替换为 `export default IndexedDBHelper;`
 *   - 保留源码注释与结构，便于打包工具 tree-shaking
 */
function buildESM() {
    const source = readFile(SRC);
    if (!UMD_EXPORT_RE.test(source)) {
        throw new Error('UMD 导出块未找到，请检查 index.js 末尾是否被修改');
    }
    const esm = source.replace(UMD_EXPORT_RE, 'export default IndexedDBHelper;');
    writeFile(ESM_OUT, esm);
}

// ============ 构建：压缩版（IIFE） ============

/**
 * 生成 IIFE 压缩产物，供浏览器 <script> 直接引入。
 *
 * 压缩策略（零依赖，纯文本处理）：
 *   1. 先移除 UMD 导出块（此时注释尚在，正则可匹配）
 *   2. 移除注释（保留 URL 协议 https://）
 *   3. 折叠空白：多空格/换行 → 单空格
 *   4. 移除标点周边空格（安全集合，避免破坏关键字与正则字面量）
 *   5. 关键字后强制保留一个空格
 *   6. 包裹为 IIFE 并挂到 window 全局
 *
 * 注意：此为轻量压缩，体积不如 terser/esbuild 极致，
 *       但无任何依赖、兼容任意 Node 版本，对本工具类体积已足够。
 */
function buildMin() {
    let source = readFile(SRC);

    // 1. 先移除 UMD 导出块（注释尚在，正则可精确匹配）
    source = source.replace(UMD_EXPORT_RE, '');

    // 2. 移除单行注释（// ...）但保留 URL 协议（https://、http://）
    source = source.replace(/(^|[^:])\/\/.*$/gm, '$1');

    // 3. 移除多行注释 /* ... */（本文件无 /*! 版权声明需要保留）
    source = source.replace(/\/\*[\s\S]*?\*\//g, '');

    // 4. 折叠所有连续空白（含换行）为单个空格
    source = source.replace(/\s+/g, ' ').trim();

    // 5. 移除标点周边空格（仅安全集合，避免破坏 return/if 等关键字与正则）
    source = source
        .replace(/\s*([;,.{}()\[\]:;])\s*/g, '$1')   // 标点
        .replace(/\s*([=<>+\-*/%!&|^~?])\s*/g, '$1')   // 运算符
        .replace(/\s*=>\s*/g, '=>');                    // 箭头函数

    // 6. 关键字后强制保留一个空格（避免 typeofx 这类粘连）
    source = source.replace(
        /\b(function|return|var|let|const|if|else|for|while|new|typeof|instanceof|void|delete|in|of|class|extends|super|this|throw|try|catch|finally|switch|case|default|break|continue|do|yield|async|await|static|get|set)\(/g,
        '$1 ('
    );
    source = source.replace(
        /\b(function|return|var|let|const|if|else|for|while|new|typeof|instanceof|void|delete|in|of|class|extends|super|this|throw|try|catch|finally|switch|case|default|break|continue|do|yield|async|await|static|get|set)\s+([^\s])/g,
        '$1 $2'
    );

    // 7. 包裹为 IIFE 并挂到 window
    const iife = `/*! fxxy-indexeddb v${readVersion()} | ISC License */
!function(w){${source}w.IndexedDBHelper=IndexedDBHelper;}(typeof window!=="undefined"?window:this);`;

    writeFile(MIN_OUT, iife);
}

function readVersion() {
    try {
        const pkg = JSON.parse(readFile(path.join(ROOT, 'package.json')));
        return pkg.version || '0.0.0';
    } catch (e) {
        return '0.0.0';
    }
}

// ============ 构建：清理 ============

function clean() {
    if (fs.existsSync(DIST_DIR)) {
        // 兼容老版本 Node：递归删除
        const files = fs.readdirSync(DIST_DIR);
        files.forEach(f => {
            const p = path.join(DIST_DIR, f);
            if (fs.statSync(p).isDirectory()) {
                fs.rmSync ? fs.rmSync(p, { recursive: true }) : cleanDir(p);
            } else {
                fs.unlinkSync(p);
            }
        });
        fs.rmdirSync(DIST_DIR);
        console.log('  cleaned dist/');
    }
}

// Node < 12 没有 fs.rmSync，用递归实现兜底
function cleanDir(dir) {
    if (fs.existsSync(dir)) {
        fs.readdirSync(dir).forEach(f => {
            const p = path.join(dir, f);
            if (fs.statSync(p).isDirectory()) cleanDir(p);
            else fs.unlinkSync(p);
        });
        fs.rmdirSync(dir);
    }
}

// ============ 构建：监听模式 ============

function watch() {
    console.log('Watching index.js for changes...');
    buildESM();
    let lastMtime = fs.statSync(SRC).mtimeMs;
    fs.watch(SRC, { persistent: true }, () => {
        const mtime = fs.statSync(SRC).mtimeMs;
        if (mtime !== lastMtime) {
            lastMtime = mtime;
            console.log(`\n[${new Date().toLocaleTimeString()}] Change detected, rebuilding ESM...`);
            try {
                buildESM();
            } catch (e) {
                console.error('Build failed:', e.message);
            }
        }
    });
}

// ============ 入口 ============

function buildAll() {
    console.log('Building...');
    buildESM();
    buildMin();
    console.log('Done.');
}

function main() {
    const arg = process.argv[2];
    switch (arg) {
        case 'esm':    buildESM(); break;
        case 'min':    buildMin(); break;
        case 'clean':  clean(); break;
        case 'watch':  watch(); break;
        case undefined:
        case 'all':    clean(); buildAll(); break;
        default:
            console.error(`Unknown command: ${arg}`);
            console.error('Usage: node build.js [esm|min|clean|watch|all]');
            process.exit(1);
    }
}

main();
