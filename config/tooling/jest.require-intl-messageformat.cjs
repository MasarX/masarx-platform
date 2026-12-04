// Node can load the synchronous ESM formatter through Jest 29’s CommonJS boundary.
module.exports = process.getBuiltinModule("module").createRequire(__filename)("intl-messageformat");
