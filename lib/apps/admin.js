import Config from '../module/utils/config/Config.js';
import { Render } from '../module/utils/render/Render.js';
import { buildSettingsPayload, parseSettingCommand, SETTING_COMMAND_REGEX, SETTING_FALLBACK_REGEX } from '../module/settings/command.js';
import { validateCustomForwardAuthor } from '../module/utils/config/app-config.js';
import { kkkLogger } from '../module/utils/primitives/logger.js';
const readConfig = file => Config[file];
export class kkkAdmin extends plugin {
    constructor() {
        super({
            name: 'kkkkkk-10086-设置',
            event: 'message',
            priority: 100,
            rule: [
                {
                    reg: SETTING_COMMAND_REGEX,
                    fnc: 'ConfigSetting',
                    permission: 'master'
                },
                {
                    reg: /^#kkk设置$/,
                    fnc: 'index_Settings',
                    permission: 'master'
                },
                {
                    reg: /^#?kkk删除缓存$/,
                    fnc: 'deltemp',
                    permission: 'master'
                },
                {
                    reg: /^#?kkk重载$/,
                    fnc: 'hotReload',
                    permission: 'master'
                },
                {
                    reg: SETTING_FALLBACK_REGEX,
                    fnc: 'settingNotFound',
                    permission: 'master'
                }
            ]
        });
        this.task = [];
    }
    /**
     * 模块换代成功后，宿主命令表重建失败也返回 true，回复按 `result.host` 区分。
     *
     * 撤过副作用后入口加载失败，旧服务不能回滚，需提示重启 Bot。
     * 命令表回滚会混用旧命令表和新版服务，必须单独说明，不能沿用重载成功的前缀。
     * 命令表重建成功也提示重启释放累计模块；未重建时说明新增或改名的命令仍需重启才生效。
     * @param e 触发命令的事件
     * @returns 模块代次切换成功时为 true
     */
    async hotReload(e) {
        const { reloadPlugin } = await import('../module/hot-reload/index.js');
        const result = await reloadPlugin({ callerExplainsSwap: true });
        if (!result.ok) {
            await e.reply(result.tornDown
                ? `重载失败，部分服务已停止，请重启 Bot（${result.reason ?? '未知原因'}）（第 ${result.generation} 代）`
                : `重载失败：${result.reason ?? '未知原因'}`);
            return false;
        }
        if (result.host?.status === 'rolledBack') {
            await e.reply(`重载失败，命令表回滚到旧版本，与新版服务混用，请重启 Bot（${result.host.reason ?? '未知原因'}）（第 ${result.generation} 代）`);
            return true;
        }
        const failedNote = result.failed > 0 ? `，${result.failed} 处撤销失败（详见日志）` : '';
        const hostNote = (() => {
            switch (result.host?.status) {
                case 'reloaded':
                    return result.host.swapped
                        ? `命令处理已换到新代（${result.host.registered} 个 app）；定时任务仍是旧代，改了推送相关的代码要重启 Bot`
                        : `命令表已重建（${result.host.registered} 个 app），新增或改名的命令已生效；重载会累计加载模块，建议重启 Bot 释放内存`;
                case 'failed':
                    return result.host.hostUntouched
                        ? `命令处理没换到新代（${result.host.reason ?? '未知原因'}），仍按旧命令表工作，与新版服务混用，请重启 Bot`
                        : `命令表重建中途出错（${result.host.reason ?? '未知原因'}），宿主状态可能不一致，建议重启 Bot`;
                default:
                    return `命令表未重建（${result.host?.reason ?? '未执行'}），新增或改名的命令仍需重启 Bot 才生效`;
            }
        })();
        await e.reply(`已重载到第 ${result.generation} 代，撤销 ${result.disposed} 处副作用${failedNote}\n` +
            hostNote);
        return true;
    }
    /**
     * `#kkk删除缓存`：统一清扫受管缓存工作区与旧弹幕、旧 HTML 渲染残留（旧弹幕跳过 10 分钟内仍在使用的文件）。
     *
     * 处理结果一律回复，返回 false 会交给后面的插件、用户什么都看不到。
     * @param e 触发命令的事件
     * @returns 恒为 true
     */
    async deltemp(e) {
        try {
            const { runProductionCacheSweep } = await import('../module/utils/cache/runtime.js');
            const { managed, legacy } = await runProductionCacheSweep('manual');
            if (managed.deleted === 0 && managed.failed === 0 && !managed.more && legacy.removed === 0 && legacy.skipped === 0 && legacy.failed === 0) {
                await e.reply('没有需要删除的缓存文件');
                return true;
            }
            const totalFailed = managed.failed + legacy.failed;
            const moreNote = managed.more ? '（仍有待续扫受管项）' : '';
            const skippedNote = legacy.skipped > 0 ? `，跳过 ${legacy.skipped} 个 10 分钟内仍在使用的文件` : '';
            const failedNote = totalFailed > 0 ? `，${totalFailed} 项清理失败（详见日志）` : '';
            await e.reply(`已清理受管缓存工作区 ${managed.deleted} 个、旧缓存 ${legacy.removed} 项${moreNote}${skippedNote}${failedNote}`);
        }
        catch (err) {
            kkkLogger.error('删除文件时出错:', err);
            await e.reply('缓存清理失败，请查看后台日志');
        }
        return true;
    }
    /**
     * `#kkk设置<项><值>`：校验通过才写配置，写完回总览图并高亮刚改的那一项。
     *
     * 非法值回提示、不落盘。主键写失败（用户 yaml 解析不了，YamlReader 拒写）就停、同义旧键也不碰：
     * 只改了旧键的话，按 `新 ?? 旧` 读的地方仍是旧值、裸读旧键的地方却是新值，比两边都没改更糟。
     * 主键写成功后同义旧键逐个都写，有没写进去的就如实回一句、不出图，免得回执上印着没存全的值。
     * 截图失败时 Render 返回 false、宿主不发空消息，这时退回一句纯文本，配置已经落盘不能没有回执。
     * @param e 触发命令的事件
     * @returns 命令已处理时为 true；整条命令不归这条规则时为 false，交还宿主
     */
    async ConfigSetting(e) {
        const command = parseSettingCommand(e.msg);
        if (!command)
            return false;
        if (command.status === 'invalid') {
            await e.reply(command.hint);
            return true;
        }
        const { item, value, display } = command;
        if (item.file === 'app' && item.key === 'forwardAuthorMode' && value === 'custom') {
            const author = validateCustomForwardAuthor(Config.app);
            if ('error' in author) {
                await e.reply(`${author.error}。请在「锅巴 → 基础配置 → 转发节点署名」填写账号和昵称，或在 app.yaml 中填写 forwardAuthorAccount 和 forwardAuthorNickname。`);
                return true;
            }
        }
        // videoSendMode 走 ModifyPro('app')：那里会同步写 sendbase64（上传侧按两者取或），不在这边另写一份联动
        const written = item.file === 'upload' && item.key === 'videoSendMode'
            ? Config.ModifyPro('app', { videoSendMode: value })
            : Config.modify(item.file, item.key, value);
        if (!written) {
            await e.reply(`「${item.name}」没能写入 config/config/${item.file}.yaml，这个文件可能有语法错误，修好后再试`);
            return true;
        }
        const failedMirrors = item.mirrorKeys.filter(key => !Config.modify(item.file, key, value));
        if (failedMirrors.length > 0) {
            await e.reply(`「${item.name}」已设为${display}，但旧键 ${failedMirrors.join('、')} 没能写入 config/config/${item.file}.yaml，再发一次这条命令补上`);
            return true;
        }
        const image = await Render('other/settings', buildSettingsPayload(readConfig, { item, display }));
        await e.reply(image || `已将「${item.name}」设为${display}${item.needsRestart ? '，这一项要重启 Bot 才生效' : ''}（总览图没能生成）`);
        return true;
    }
    async index_Settings(e) {
        const image = await Render('other/settings', buildSettingsPayload(readConfig));
        await e.reply(image || '设置总览图没能生成。改单项发 #kkk设置<项><值>，完整配置在锅巴面板里看');
        return true;
    }
    async settingNotFound(e) {
        await e.reply('找不到这个设置项，发送 #kkk设置 查看全部可设置项');
        return true;
    }
}
