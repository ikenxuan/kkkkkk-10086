import { Render } from '../module/utils/render/Render.js';
import { buildHelpGroups } from '../module/help/content.js';
import { collectRuntimeReport } from '../module/utils/diagnostics/runtime-report.js';
import { checkYunzaiVersion } from '../module/utils/diagnostics/yunzai-version.js';
// 菜单结构照搬上游 karin-plugin-kkk 的 apps/help.ts；#kkk更新日志 在 apps/update.ts（和「更新」同一份 git 数据源）
const buildMenuForRole = (role) => {
    const filterItems = (items = []) => items
        .filter(item => !item.roles || item.roles.includes(role))
        .map(({ title, description, icon }) => ({ title, description, icon }));
    return buildHelpGroups().map(group => {
        const items = filterItems(group.items);
        const subGroups = group.subGroups
            ?.map(sub => ({ title: sub.title, items: filterItems(sub.items) }))
            .filter(sub => sub.items.length > 0);
        return { title: group.title, items, subGroups };
    }).filter(group => group.items.length > 0 || (group.subGroups && group.subGroups.length > 0));
};
export class kkkHelp extends plugin {
    constructor() {
        super({
            name: 'kkk帮助',
            event: 'message',
            priority: 2000,
            rule: [
                {
                    reg: '^#?kkk帮助$',
                    fnc: 'help'
                },
                {
                    reg: '^#?kkk版本$',
                    fnc: 'version'
                }
            ]
        });
    }
    /** `#kkk版本`：运行环境诊断卡，宿主版本偏低时追加一张升级告警卡 */
    async version(e) {
        const img = await Render('other/runtime', collectRuntimeReport(e));
        await e.reply(img);
        // 升级告警挂在 #kkk版本 而不是启动推给主人：用户主动问才回答，不会每次重启刷屏
        const outdated = checkYunzaiVersion();
        if (outdated) {
            await e.reply(await Render('other/version_warning', {
                requireVersion: outdated.required,
                currentVersion: outdated.current
            }));
        }
        return true;
    }
    async help(e) {
        const role = e.isMaster ? 'master' : 'member';
        const menu = buildMenuForRole(role);
        // 契约里 list 必填；Help.tsx 目前只读 menu，照上游摊平填进来免得模板改回读 list 时变空
        const list = menu.flatMap(group => [
            ...group.items.map(({ title, description }) => ({ title, description })),
            ...(group.subGroups?.flatMap(sub => sub.items.map(({ title, description }) => ({ title, description }))) ?? [])
        ]);
        const img = await Render('other/help', {
            title: 'KKK插件帮助页面',
            role,
            menu,
            list
        });
        await e.reply(img);
        return true;
    }
}
