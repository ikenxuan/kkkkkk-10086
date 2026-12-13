import fs from 'node:fs';
import { basename, join } from 'node:path';
import { ClientPath, PluginPath } from '../../../dir.js';
import { isRecord } from '../primitives/record.js';
const hostPackageJson = readPackageMetadata(join(ClientPath, 'package.json'));
const pluginPath = PluginPath.replace(/\\/g, '/');
const pluginName = basename(pluginPath);
const getBotName = () => typeof Bot !== 'undefined' && Array.isArray(Bot.uin) ? 'TRSS-Yunzai' : 'Miao-Yunzai';
const BotVersion = hostPackageJson.version;
export default {
    get version() {
        return readPackageMetadata(join(PluginPath, 'package.json')).version;
    },
    /** 每次都重读 `package.json`，与 `version` 同理 */
    get repository() {
        return readPackageMetadata(join(PluginPath, 'package.json')).repository;
    },
    pluginName,
    pluginPath,
    get BotName() {
        return getBotName();
    },
    get hostDisplayName() {
        return hostPackageJson.name === 'jiuli' || process.env.JIULI_PID === String(process.pid) ? 'JiuLi' : getBotName();
    },
    BotVersion
};
function readPackageMetadata(file) {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isRecord(value) || typeof value.version !== 'string') {
        throw new TypeError(`package.json version is invalid: ${file}`);
    }
    const repo = isRecord(value.repository) ? value.repository.url : value.repository;
    return { name: value.name, version: value.version, repository: typeof repo === 'string' && repo ? repo : null };
}
