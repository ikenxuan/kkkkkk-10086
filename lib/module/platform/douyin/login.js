import fs from 'node:fs';
import { join } from 'node:path';
import { buildAmagiRequestConfig, getAmagiClient } from '../../utils/amagi/amagi-client.js';
import { CONFIRM_TIMEOUT, createLoginSettler, LOGIN_RECALL_DEADLINE_MS, persistLoginCookie } from '../common/login-session.js';
import { readImageBytes } from '../../utils/render/image-payload.js';
import { resolveTriggerAvatarUrl } from '../../utils/primitives/avatar.js';
import Common from '../../utils/host/Common.js';
import Config from '../../utils/config/Config.js';
import { Render } from '../../utils/render/Render.js';
import { kkkLogger } from '../../utils/primitives/logger.js';
/**
 * 下面这几个常量原样取自上游 3cf285ae（`platform/douyin/login.ts`），逐条的来历：
 *
 * - 等扫码的窗口由 {@link LOGIN_RECALL_DEADLINE_MS}（共用模块，110 秒撤回决策线）封顶；
 *   上游 dce1f124 同样改成了 110 秒。
 * - {@link CONFIRM_TIMEOUT}（定义在 `platform/common/login-session`）、{@link CODE_INPUT_TIMEOUT}、
 *   {@link CODE_MAX_ATTEMPTS}：上游没写理由，这里也不替它编一个，只记下取值与出处。
 * - {@link REQUIRED_COOKIES}：上游列的那几个键，缺任何一个都只是告警而非失败 ——
 *   抖音并非每次登录都把它们全下发。
 */
/** 等待用户回填短信验证码的时限（秒） */
const CODE_INPUT_TIMEOUT = 90;
/** 短信验证码允许的重试次数 */
const CODE_MAX_ATTEMPTS = 3;
/** 6 位数字验证码 */
const CODE_PATTERN = /^\d{6}$/;
/** 登录凭证里需要确认下发的关键 cookie */
const REQUIRED_COOKIES = ['sessionid', 'sessionid_ss', 'sid_guard', 'uid_tt', 'uid_tt_ss', 'ttwid'];
/**
 * 抖音扫码登录
 *
 * 协议层在 `@ikenxuan/amagi` 的登录会话引擎里，这里只负责与用户的交互和终态收口，
 * 全程不启动浏览器。
 * @param e 消息事件
 * @param options 登录选项
 */
export const dylogin = async (e, options = {}) => {
    const login = createLoginSettler(e, '[抖音登录]');
    const { tracker, finish, bail, handleTimeout, stopWatch } = login;
    const waitForCode = options.waitForCode;
    /** 短信验证码已发出，重试时不再发第二条 */
    let codeSent = false;
    /** 已向服务端提交过验证码，用来把「验证失败」和其它失败分开 */
    let verifySubmitted = false;
    /** 闭包计数器：答错后引擎照旧轮询并再次回调 onChallenge，用掉的机会数只能记在会话外面 */
    let attempt = 0;
    /** 下一次向用户要验证码时的提示文案 */
    let prompt = '';
    /** answer() 失败不抛，失败原因只进事件总线，答错验证码的提示靠它还原 */
    let busError;
    /**
     * 收口一次失败。验证码被否是唯一还能再来一次的失败
     * @param error 引擎给出的错误
     * @throws LoginWatchStopped 机会用尽或与验证码无关的失败一律叫停
     */
    const handleFailure = (error) => {
        // 还有机会就什么都不做：引擎照旧轮询，下一次 onChallenge 会带着剩余次数重新要码
        if (verifySubmitted && error.code === 'PARAM_INVALID' && attempt < CODE_MAX_ATTEMPTS)
            return;
        // 排在「验证失败」前面：截止发生在服务端回话之前，码对不对还不知道，不能让用户以为填错了
        if (login.scanned && error.code === 'COOKIE_EXPIRED')
            return stopWatch(handleTimeout);
        stopWatch(verifySubmitted
            ? async () => await bail(`验证失败：${error.message}`)
            : async () => await login.handleLoginError(error));
    };
    // 摘监听器要的是装上去的那个函数对象，所以先留个槽；`getAmagiClient()` 自己可能抛，不能挪出 try
    let detachSessionError;
    try {
        // 不套 wrapAmagiClient：它把每个函数值都包成 async，同步的 qrcode() 会变成 Promise，.watch() 直接是 undefined
        const client = getAmagiClient();
        const onSessionError = (payload) => { busError = payload.error; };
        client.events.on('session:error', onSessionError);
        detachSessionError = () => { client.events.off('session:error', onSessionError); };
        await tracker.send('免责声明:\n您将通过扫码完成获取抖音网页端的用户登录凭证（ck），该ck将用于请求抖音 WEB API 接口。\n本BOT不会上传任何有关你的信息到第三方，所配置的 ck 只会用于请求官方 API 接口。\n我方仅提供视频解析及相关抖音内容服务，若您的账号封禁、被盗等处罚与我方无关。\n害怕风险请勿扫码 ~');
        await client.douyin.login.qrcode(buildAmagiRequestConfig()).watch({
            signal: login.signal,
            // 确认与短信验证阶段的总上限就是它：扫码后只清掉扫码定时器，不另设窗口；不传的话引擎默认停在二维码的 expiresAt 上
            timeoutMs: LOGIN_RECALL_DEADLINE_MS + CONFIRM_TIMEOUT,
            onQrcode: async (qrcode) => {
                // 二维码实际只有约 60 秒有效期，等到 110 秒才提示超时会让用户白等
                const scan = login.armScan(qrcode.expiresInSec);
                kkkLogger.mark(`[抖音登录] 二维码已获取，有效期 ${qrcode.expiresInSec} 秒`);
                const rendered = await Render('douyin/qrcodeImg', {
                    share_url: qrcode.content,
                    avatarUrl: resolveTriggerAvatarUrl(e),
                    expiresHint: scan.expiresHint
                });
                const qrcodeImage = rendered ? rendered[0] : undefined;
                if (!qrcodeImage)
                    throw new Error('生成二维码图片失败');
                // 顺手落一份到 temp：图被适配器吞掉或被撤回后，这是唯一还能拿到二维码的地方
                const qrcodeBytes = readImageBytes(qrcodeImage);
                if (qrcodeBytes) {
                    await Common.mkdir(Common.tempDri.default);
                    fs.writeFileSync(join(Common.tempDri.default, 'DouyinLoginQrcode.png'), new Uint8Array(qrcodeBytes));
                }
                await tracker.send(rendered);
                login.markQrSent();
            },
            onScanned: async () => {
                // 叫停后在途那一轮带回的扫码不算数：结论已定，再提示「请授权」只会误导
                if (!login.acceptScanned())
                    return;
                await tracker.recallAll();
                await tracker.send('二维码已扫码，请在手机上授权以登录');
            },
            onChallenge: async (challenge) => {
                await login.beginChallenge();
                // 先确认有人能把验证码递回来：没有交互上下文时发出去的短信没人消费，白扣一次账号的发码额度
                if (typeof waitForCode !== 'function') {
                    return stopWatch(async () => await bail('此次登录需要短信二次验证，但当前运行环境没有验证码输入上下文。请改用「#设置抖音ck」手动保存 ck。'));
                }
                // 「普通账号 mobile_sms_verify / 辅助验证 assist_mobile_sms_verify」的挑选已由会话引擎内化，这里只认它挑不出短信方式的那种
                if (challenge.kind !== 'sms') {
                    kkkLogger.warn(`[抖音登录] 服务端给出的验证方式均不支持: ${challenge.kind}`);
                    return stopWatch(async () => await bail(`账号触发了二次验证，但当前仅支持短信验证码，服务端给出的方式为：${challenge.kind}`));
                }
                // 第 2 次起说明上一次的答案被服务端否了，原因只能从总线上捞
                if (attempt > 0) {
                    if (busError)
                        handleFailure(busError);
                    prompt = `验证码错误，请重新发送（剩余 ${CODE_MAX_ATTEMPTS - attempt} 次机会）`;
                }
                if (!codeSent) {
                    const sent = await challenge.sendCode();
                    if (!sent.ok) {
                        return stopWatch(async () => await bail(`短信验证码发送失败：${sent.error.message}`));
                    }
                    codeSent = true;
                    kkkLogger.mark(`[抖音登录] 二次验证方式: ${challenge.availableWays.join('、')}`);
                    const target = challenge.maskedMobile || '扫码设备绑定的手机号';
                    prompt = `此次登录需要二次验证\n6 位数验证码已发送至 ${target}\n请在 ${CODE_INPUT_TIMEOUT} 秒内直接回复该验证码`;
                }
                while (attempt < CODE_MAX_ATTEMPTS) {
                    attempt += 1;
                    const code = (await waitForCode(prompt, CODE_INPUT_TIMEOUT)).trim();
                    // 宿主 awaitContext 到点只 resolve(false)、不发文案，下面 bail 这句是用户唯一看到的超时提示
                    if (!code) {
                        return stopWatch(async () => await bail('等待验证码超时，登录已取消'));
                    }
                    if (!CODE_PATTERN.test(code)) {
                        if (attempt >= CODE_MAX_ATTEMPTS) {
                            return stopWatch(async () => await bail('输入格式不正确，登录已取消'));
                        }
                        prompt = `请只发送 6 位数字验证码（剩余 ${CODE_MAX_ATTEMPTS - attempt} 次机会）`;
                        continue;
                    }
                    verifySubmitted = true;
                    // 条件类型在 C 未解析前无法证明，断言只是替编译器收口，不是类型不匹配
                    return { code };
                }
                // 机会用尽，v6 在这里同样是静默收尾，该发的提示上面已经发过
                return stopWatch(async () => await tracker.recallAll());
            },
            onSuccess: credential => {
                const task = async () => {
                    // answer() 没有「已受理」回调，能确定二次验证通过的最早时刻就是登录成功
                    if (verifySubmitted) {
                        kkkLogger.mark('[抖音登录] 二次验证通过');
                        await tracker.send('验证通过，正在完成登录…');
                    }
                    if (!credential.cookie) {
                        await finish('已确认登录，但服务端未下发登录凭证，请稍后重试');
                        return;
                    }
                    if (!persistLoginCookie(credential.cookie, {
                        required: REQUIRED_COOKIES,
                        logTag: '[抖音登录]',
                        write: value => Config.modify('cookies', 'douyin', value)
                    })) {
                        await finish('登录已确认，但凭证写入 cookies.yaml 失败，请检查文件权限后重新登录');
                        return;
                    }
                    await finish('登录成功！用户登录凭证已保存至cookies.yaml');
                };
                return login.succeed(task);
            },
            onError: error => handleFailure(error),
            onState: state => login.onState(state, handleFailure, '抖音')
        });
    }
    catch (error) {
        login.settleCrash(error, () => login.handleLoginError(error));
    }
    // 实例是缓存共用的，不摘监听器下一轮登录会把这一轮的 busError 一起写
    detachSessionError?.();
    // 引擎截止与取消都经 onError 收口，只有 watch() 不经任何回调直接返回时 settle 才是空的，按等待超时处理
    await login.close(handleTimeout);
    return true;
};
