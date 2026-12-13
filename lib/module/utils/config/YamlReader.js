import fs from 'node:fs';
import YAML from 'yaml';
import { isRecord } from '../primitives/record.js';
import { kkkLogger } from '../primitives/logger.js';
export default class YamlReader {
    filePath;
    document;
    /**
     * 解析失败时置真，`write()` 据此拒绝落盘：否则空文档接着 `set()`+`write()`，
     * 用户 yaml 少写一个缩进就会被截成只剩刚设的那个键（Config.modify / 锅巴保存都走这里）。
     */
    degraded;
    /** 解析失败时 document 是空文档，「先读现状再写回」的调用方要在带副作用的改动前先问这个。 */
    get writable() {
        return !this.degraded;
    }
    constructor(filePath) {
        this.filePath = filePath;
        try {
            this.document = this.parseDocument();
            this.degraded = false;
        }
        catch (error) {
            kkkLogger.error(`解析YAML文件失败: ${filePath}`, error);
            this.document = new YAML.Document({});
            this.degraded = true;
        }
    }
    parseDocument() {
        try {
            const fileContent = fs.readFileSync(this.filePath, 'utf8');
            const document = YAML.parseDocument(fileContent);
            if (document.errors.length > 0)
                throw document.errors[0];
            const value = document.toJS();
            if (!isRecord(value))
                throw new TypeError('YAML root must be a non-array record');
            return document;
        }
        catch (error) {
            kkkLogger.error(`读取YAML文件失败: ${this.filePath}`, error);
            throw error;
        }
    }
    /** 返回值是「到底写进磁盘了没有」，与 `rm()` 同约定；不透出来锅巴面板会在拒写时照样回「保存成功」。 */
    set(key, value) {
        try {
            if (key.includes('.'))
                this.document.setIn(key.split('.'), value);
            else
                this.document.set(key, value);
            return this.write();
        }
        catch (error) {
            kkkLogger.error(`设置YAML配置失败 [${key}]:`, error);
            return false;
        }
    }
    rm(key) {
        try {
            if (key.includes('.'))
                this.document.deleteIn(key.split('.'));
            else
                this.document.delete(key);
            return this.write();
        }
        catch (error) {
            kkkLogger.error(`删除YAML配置失败 [${key}]:`, error);
            return false;
        }
    }
    get(key) {
        try {
            const value = key.includes('.')
                ? this.document.getIn(key.split('.'))
                : this.document.get(key);
            return value;
        }
        catch (error) {
            kkkLogger.error(`获取YAML配置失败 [${key}]:`, error);
            return undefined;
        }
    }
    write() {
        // 解析失败过就不写：此时 document 是空文档，落盘等于清空用户配置
        if (this.degraded) {
            kkkLogger.error(`拒绝写入YAML文件（解析失败，写入会清空原内容）: ${this.filePath}`);
            return false;
        }
        try {
            fs.writeFileSync(this.filePath, this.document.toString({
                lineWidth: -1,
                simpleKeys: true
            }), 'utf8');
            return true;
        }
        catch (error) {
            kkkLogger.error(`写入YAML文件失败: ${this.filePath}`, error);
            return false;
        }
    }
}
