import { execFileSync } from 'node:child_process';
import { PluginPath } from '../dir.js';
import { getInstallState, getReleaseChannel } from '../module/tooling/release-channel.js';
import Config from '../module/utils/config/Config.js';
import { Render } from '../module/utils/render/Render.js';
import { getUpdateNotifyChannels } from '../module/utils/config/app-config.js';
import { sendToMasters } from '../module/utils/host/master-message.js';
import { kkkLogger } from '../module/utils/primitives/logger.js';
import { checkRemoteVersion, getUpdateState } from '../module/utils/diagnostics/update-check.js';
import Version from '../module/utils/diagnostics/Version.js';
// 宿主导出的类名是小写的 update，这里改名以便与本文件的 update 方法区分
import { update as HostUpdate } from '../runtime/update.js';
/** git 探测的超时时间，和 release-channel.ts 取同一个量级：别让卡住的 git 冻死 bot */
const GIT_TIMEOUT_MS = 2000;
/** 和宿主 `other/update.js` 的 `getLog()` 取同一个上限 */
const LOG_LIMIT = 100;
/** 宿主 getLog 会跳过的合并提交前缀 */
const MERGE_SUBJECT = 'Merge branch';
/**
 * 远端比本地多出来的那些提交。
 *
 * `checkRemoteVersion()` 内部刚 `git fetch` 过，这个 ref 已经是新的，读它不再走一次网络。
 */
const REMOTE_RANGE = 'HEAD..@{upstream}';
/** 更新检测的定时间隔：每 6 小时（秒 分 时 日 月 星期） */
const CHECK_CRON = '0 0 */6 * * *';
/** 渠道的展示名与安装分支；标签照抄上游 `apps/update.ts` 的 UPDATE_CHANNEL_LABELS */
const CHANNEL_TEXT = {
    stable: { label: '正式版', branch: 'master' },
    rc: { label: '预览版', branch: 'preview' },
    beta: { label: '测试版', branch: 'dev' }
};
/**
 * 读插件目录的 git 提交。
 *
 * 参数刻意和宿主 `other/update.js` 的 `getLog()` 保持一致
 * （`git log -100 --pretty="%h||[%cd] %s" --date=format:"%F %T"`，跳过 Merge branch），
 * 因为要出图的就是 `#更新日志` 那份数据。
 *
 * 没有直接调 `up.updateLog()`：那个方法内部 `this.reply(await this.getLog())` 自己就把
 * 消息发出去了，而 `getLog()` 的返回值是 `Bot.makeForwardArray(...)` 包好的转发消息，
 * 不是可以再拿来渲染的数据 —— 想取回列表就得去反解转发消息的结构，那个结构各适配器
 * 不一样。所以这里复刻同一条 git 命令，数据等价、不依赖消息形状。
 *
 * 失败返回 `null` 而不是空数组：调用方要能区分「不是 git 安装 / git 跑挂了」和
 * 「确实一条提交都没有」，前者该提示用户，后者只是空列表。
 *
 * @param range 提交范围（如 `HEAD..@{upstream}`）；不传时读本地历史，与宿主 getLog 等价
 * @returns 提交列表；git 不可用或命令失败时为 `null`
 */
const readGitCommits = (range) => {
    try {
        const raw = execFileSync('git', [
            'log',
            `-${LOG_LIMIT}`,
            '--pretty=%h||%ad||%s',
            '--date=format:%F %T',
            ...(range ? [range] : [])
        ], {
            cwd: PluginPath,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: 1024 * 1024
        });
        return raw
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean)
            .map(line => {
            // subject 里可能自带 '||'，所以只切前两段，其余原样拼回去
            const [hash = '', date = '', ...rest] = line.split('||');
            return { hash, date, subject: rest.join('||') };
        })
            .filter(item => item.hash && item.subject && !item.subject.includes(MERGE_SUBJECT));
    }
    catch {
        return null;
    }
};
/** 提交列表 -> `other/changelog` 要的 markdown */
const commitsToMarkdown = (commits) => {
    const lines = [];
    let currentDate = '';
    for (const commit of commits) {
        const day = commit.date.split(' ')[0] ?? '';
        if (day !== currentDate) {
            currentDate = day;
            lines.push('', `# ${day}`, '');
        }
        lines.push(`* \`${commit.hash}\` ${commit.subject}`);
    }
    return lines.join('\n').trim();
};
/**
 * 「有新版本」的提醒消息，定时任务和 `#kkk检查更新` 共用。
 *
 * 提交取远端那一侧（{@link REMOTE_RANGE}）而不是本地 `git log`：提醒里要展示的是
 * 「更新能拿到什么」，本地已有的提交对主人没有信息量。
 *
 * 卡片缺席时只发文案：`Render()` 渲染失败返回的是 `false`，把它当消息段发出去
 * 只会让适配器收到一个认不出的东西。
 *
 * @param result `checkRemoteVersion()` 的结论
 * @returns 摊平好的消息段数组，首段是文案
 */
const buildUpdateNotice = async (result) => {
    const remoteVersion = result.remoteVersion ?? '';
    const text = [
        `检测到 ${Version.pluginName} 有新版本`,
        `当前版本：${result.localVersion}`,
        `最新版本：${remoteVersion}`,
        '发送 #kkk更新 即可更新'
    ].join('\n');
    const commits = readGitCommits(REMOTE_RANGE);
    if (!commits?.length) {
        kkkLogger.warn('[更新检测] 读不到远端的新提交，只发送文字提醒');
        return [text];
    }
    const img = await Render('other/changelog', {
        markdown: commitsToMarkdown(commits),
        Tip: true,
        localVersion: result.localVersion,
        remoteVersion,
        lagVersionCount: result.lagVersionCount,
        channel: result.channel
    });
    if (!img) {
        kkkLogger.warn('[更新检测] 更新日志卡片渲染失败，只发送文字提醒');
        return [text];
    }
    // 图片段必须摊平，不能整个塞进去：套一层数组会让适配器认不出段、图被静默吞掉（实测现场记在 `utils/host/master-message.ts` 的 `sendMasterMessage` 里）
    return [text, ...img];
};
/**
 * 「其他分支有新版本」的文字提醒，与 {@link buildUpdateNotice} 分开发。
 *
 * 不出卡片：卡片文案写死了「发送 #kkk更新」，而 `#kkk更新` 只拉当前安装的分支，跨渠道的版本靠它拿不到。
 * 聊天里点不开 README 的锚点，因此直接列出手工切换的条件与命令。
 *
 * @param localVersion 当前安装的版本
 * @param updates 要列出的跨渠道版本，由调用方按场景过滤好，至少一条
 * @returns 整条文案
 */
const buildCrossChannelNotice = (localVersion, updates) => {
    const target = CHANNEL_TEXT[updates[0]?.channel ?? 'stable'].branch;
    return [
        `其他分支有新版本（当前安装 ${getInstallState().branch ?? '本地版（无分支）'}：${localVersion}）`,
        ...updates.map(({ channel, version }) => channel === 'beta'
            ? `· ${CHANNEL_TEXT.beta.label}（dev 源码分支，需自行构建）：${version}`
            : `· ${CHANNEL_TEXT[channel].label}（${CHANNEL_TEXT[channel].branch}）：${version}`),
        '#kkk更新 只会更新当前安装的分支。要换分支，在插件目录按以下顺序手工执行，任何一步失败都停止：',
        'git status --short',
        '有修改、未跟踪文件或命令失败就停止；自行处理后重新检查，只有检查成功且无输出才能继续。',
        '检查通过后执行：',
        `git remote set-branches --add origin ${target}`,
        '上一步成功后才执行：',
        `git fetch --depth=1 origin ${target}`,
        '上一步成功后才检查本地目标分支：',
        `git branch --list ${target}`,
        '检查失败就停止；只有成功且无输出才代表本地目标不存在。',
        '以下两种情况只执行符合条件的一条，失败就停止，不能再试另一条：',
        `本地已有 ${target} 时，只切换已有分支：`,
        `git checkout ${target}`,
        '',
        `本地没有 ${target} 时，才新建跟踪分支：`,
        `git checkout --track -b ${target} origin/${target}`,
        '切换已有分支不等于更新到远端最新。已有分支的 upstream 保持原样，未配置或指向其他分支时不自动设置或修正，需自行检查处理。',
        ...(updates.length > 1 ? ['换成其他分支同理，把每一处目标分支名替换为要切换的分支。'] : []),
        '然后在 Yunzai 根目录执行 pnpm install 并重启。详见 README「切换已安装的分支」'
    ].join('\n');
};
/**
 * `#kkk更新帮助` 的面板数据。
 *
 * 远端版本走 `getUpdateState()` 而不是 `checkRemoteVersion()`：后者要 `git fetch`，
 * 一条纯展示的命令不该挂在 30 秒的网络超时上。前者只读上一次检查落盘的状态，
 * 同步、不走网络，没查过就如实写「尚未检查」，不编版本号。
 *
 * 不写返回类型：靠推断让 `Render('other/updateHelp', ...)` 真拿模板契约校验。
 */
const buildUpdateHelpData = () => {
    const install = getInstallState();
    const remote = getUpdateState();
    const releaseType = getReleaseChannel();
    // 本地版的状态文件里本来就没有 remoteVersion，按「尚未检查」印会让检查过的用户也一直看到这句
    const status = releaseType === 'Local'
        ? 'local'
        : remote.remoteVersion === null ? 'unknown' : remote.hasUpdate ? 'update' : 'latest';
    return {
        currentVersion: Version.version,
        releaseType,
        install: {
            branch: install.branch,
            dirty: install.dirty,
            ahead: install.ahead,
            source: install.source
        },
        remote: {
            status,
            version: remote.remoteVersion,
            checkedAt: remote.checkedAt === null
                ? null
                : new Intl.DateTimeFormat('zh-CN', {
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false
                }).format(new Date(remote.checkedAt))
        }
    };
};
/**
 * 私聊主人。
 *
 * 用 `sendToMasters` 而不是 `sendMasterMessage`：后者的文案硬编码成「推送任务出错」，是推送错误路径专用的。
 *
 * @param segments 已经摊平好的消息段
 */
const sendToMaster = async (segments) => {
    const failed = await sendToMasters(segments);
    if (!failed)
        kkkLogger.warn('[更新检测] 宿主没有 Bot.sendMasterMsg，更新提醒未能发出');
    else if (failed.length > 0)
        kkkLogger.warn(`[更新检测] 更新提醒没能私聊到主人 ${failed.join('、')}`);
};
export class kkkUpdate extends plugin {
    constructor() {
        super({
            // 必须带 kkk 前缀：宿主 `plugins/other/update.js` 的 name 也是「更新」，而群级 disable/enable 按 name 查，裸着会和它共用同一个开关
            name: 'kkk更新',
            event: 'message',
            priority: 1000,
            rule: [
                {
                    // 排在 `#kkk更新` 前面：那条规则一旦哪天丢了 `$`，长命令会被它当前缀吃掉，顺序能兜住这一跳。
                    reg: /^#kkk更新帮助$/,
                    fnc: 'updateHelp'
                },
                {
                    // 结尾锚点不能少：宿主按 rule 数组顺序逐条试，没有 `$` 时 `#kkk更新日志` 会被这条先吃掉，下面那条出卡片的规则就永远进不去。
                    reg: /^#kkk(插件)?(强制)?更新$/,
                    fnc: 'update'
                },
                {
                    // 更新日志放在这里而不是 help.ts：它读的是本插件目录的 git 提交，和「更新」是同一份数据来源，跟帮助页没有关系。
                    reg: /^#?kkk更新日志$/,
                    fnc: 'updateLog'
                },
                {
                    reg: /^#kkk检查更新$/,
                    fnc: 'checkUpdate'
                }
            ]
        });
        const task = [];
        this.task = task;
        if (Config.app.updateCheck) {
            task.push({
                cron: CHECK_CRON,
                name: '[kkkkkk-10086] 插件更新检测',
                fnc: async () => { await this.checkUpdateTask(); },
                log: true
            });
        }
    }
    /**
     * 定时检测：只有真的该提醒才出声。
     *
     * 上游那套「回复提醒消息即执行更新」（`hooks.message.friend` + `kkk:update:msgId`）
     * 没有跟：宿主 TRSS-Yunzai 只有按 `rule[]` 正则匹配这一条派发路径，没有「回复某条
     * 消息触发」的等价钩子。所以提醒里直接把 `#kkk更新` 这条命令写出来。
     */
    async checkUpdateTask() {
        try {
            const result = await checkRemoteVersion(getUpdateNotifyChannels(Config.app));
            const crossUpdates = result.crossChannel.filter(item => item.status === 'update');
            if (result.status === 'update') {
                await sendToMaster(await buildUpdateNotice(result));
            }
            else {
                // locked 是「这个版本已经提醒过」，latest / unknown 更没什么可说的：定时任务路径上多发一条就是给主人刷屏，网络不通尤其会天天撞上。
                kkkLogger.debug(`[更新检测] 本轮结论 ${result.status}${result.reason ? `：${result.reason}` : ''}`);
            }
            if (crossUpdates.length)
                await sendToMaster([buildCrossChannelNotice(result.localVersion, crossUpdates)]);
        }
        catch (error) {
            kkkLogger.error('[更新检测] 定时检测出错', error);
        }
    }
    /** `#kkk检查更新`：主人主动问一次，四种结论都回报 */
    async checkUpdate(e) {
        if (!e.isMaster)
            return false;
        const result = await checkRemoteVersion(getUpdateNotifyChannels(Config.app));
        // locked 只表示「定时任务已经提醒过这个版本」，主人主动问的时候那跟他无关，所以和 update 一样出卡片
        if (result.status === 'update' || result.status === 'locked') {
            await e.reply(await buildUpdateNotice(result));
        }
        else if (result.status === 'latest') {
            await e.reply(result.channel === 'Local'
                ? '当前是本地版（读不到安装分支），没有对应的发布渠道可比，只检查额外订阅的渠道'
                : `当前已是最新版本 ${result.localVersion}`);
        }
        else {
            await e.reply(`检查更新失败：${result.reason ?? '未知原因'}`);
        }
        // 跨渠道的 locked 也列出来，理由同上
        if (result.crossChannel.length)
            await e.reply(buildCrossChannelNotice(result.localVersion, result.crossChannel));
        if (result.crossChannelError)
            await e.reply(`其他渠道的版本查询失败（${result.crossChannelError}）`);
        return true;
    }
    /**
     * `#kkk更新`：转交宿主的更新流程。
     *
     * 这里不调 `clearUpdateLock()`：`up.update()` 是异步且不返回结果的（下面那行没有 await，
     * 宿主也不给结论），装成功没成功判断不出来。而提醒锁本来就不会挡住新版本 ——
     * `checkRemoteVersion` 在本地版本追上锁定版本时会自己解锁（`update-check.ts` 的解锁规则，每个渠道各一把锁）。
     * 反过来在这里盲清锁，只会让更新失败的用户每 6 小时再收一次同一条提醒。
     */
    update(e) {
        // 更新是主人专属；非主人直接放行，让后面的插件有机会处理
        if (!e.isMaster)
            return false;
        let msg = e.msg;
        msg = msg.replace(/kkk(插件)?/, '');
        msg += Version.pluginName;
        e.msg = msg;
        const up = new HostUpdate(e);
        up.e = e;
        up.update();
        return true;
    }
    /**
     * `#kkk更新日志`：出插件目录 git 里的提交记录。
     *
     * 读 git 而不是随包 CHANGELOG.md：后者是发布说明，不是「这次更新拉到了什么」。
     * 用户装的是 `--depth=1` 的浅克隆，`git pull` 之后新提交就落在本地历史里，
     * 直接读 git 才是真正拉到的东西。
     */
    async updateLog(e) {
        const commits = readGitCommits();
        if (commits === null) {
            await e.reply('读取不到 git 提交记录。压缩包安装或插件目录不是 git 仓库时没有这份数据，可执行 #kkk版本 查看当前版本。');
            return true;
        }
        if (commits.length === 0) {
            await e.reply('git 里还没有可显示的提交记录。');
            return true;
        }
        const img = await Render('other/changelog', {
            markdown: commitsToMarkdown(commits),
            // 这条命令只列本地 git 的提交，不联网比对版本，所以不进「更新提示」分支
            Tip: false,
            localVersion: Version.version,
            remoteVersion: Version.version
        });
        await e.reply(img);
        return true;
    }
    /**
     * `#kkk更新帮助`：出更新渠道面板，列清当前分支、发布通道与本地/远端版本。
     *
     * 只给主人：面板把安装目录的 git 状态（分支、是否有未提交改动、领先多少提交）都摊开了，
     * 那是部署信息，不该发给群成员。非主人返回 `false` 交还宿主，让后面的插件有机会处理。
     */
    async updateHelp(e) {
        if (!e.isMaster)
            return false;
        await e.reply(await Render('other/updateHelp', buildUpdateHelpData()));
        return true;
    }
}
