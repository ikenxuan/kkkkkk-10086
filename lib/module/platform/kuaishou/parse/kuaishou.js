import { Base } from '../../../utils/host/Base.js';
import Config from '../../../utils/config/Config.js';
import { Render } from '../../../utils/render/Render.js';
import { Networks } from '../../../utils/Network/index.js';
import { downloadVideo } from '../../../utils/host/upload.js';
import { wasMessageSent } from '../../../utils/primitives/send-result.js';
import { kuaishouCommentLimit } from '../../common/comment-limit.js';
import { runMediaTasks, VIDEO_DOWNLOAD_TIMEOUT_MS } from '../../../utils/parse/media-tasks.js';
import { reportMedia } from '../../../utils/statistics/media-metrics.js';
import { parseSucceeded, parseUnresolved } from '../../../utils/parse/parse-outcome.js';
import comments, {} from './comments.js';
import { fetchKuaishouEmojiList, fetchKuaishouWorkComments } from './getdata.js';
import { runWithRiskChallengeHandler } from '../../../utils/amagi/soft-error.js';
import { kkkLogger } from '../../../utils/primitives/logger.js';
/**
 * 快手视频 CDN 的请求头，探测体积与视频下载共用这一份。
 *
 * `Base` 的 `this.headers` 是冻结的 `baseHeaders` 的按实例拷贝，只有 UA / Accept / accept-language
 * 三个通用字段、不含任何平台的 Referer/Cookie；这两跳都不走 amagi（是本仓库自己用 `Networks` /
 * `downloadVideo` 发的），快手的防盗链头只能在这里补。
 *
 * 只补 `Referer` / `Origin`：`Host` 由 axios 按 URL 自己算（写死会指错 CDN 域名）。
 * Cookie 显式置空：取 `content-length` 和下载视频都用不着它，也不该把 ck 发给视频 CDN，
 * 置空而不是不写，是为了不让 `base` 里将来混进来的 Cookie 透传出去。
 */
const kuaishouMediaHeaders = (base) => ({
    ...base,
    Referer: 'https://www.kuaishou.com/',
    Origin: 'https://www.kuaishou.com',
    Cookie: ''
});
/**
 * 图片类作品的 `photoType` → 提示里的形态名。
 *
 * 判据写成「认图片类、其余归视频」：视频类的取值不止 `VIDEO`（还有 `SPHERICAL_VIDEO`
 * / `PAY_COURSE_VIDEO`），平台再加一种视频才不会被误判成图片。
 * 不拿 `photo.type` 分类 —— amagi 的 `KsPhoto` 注明它五份样本恒为 1。
 */
const PICTURE_WORK_LABELS = {
    VERTICAL_ATLAS: '图集',
    HORIZONTAL_ATLAS: '图集',
    SINGLE_PICTURE: '单图'
};
/** HLS 播放列表地址。直链都带 query，所以按路径后缀判，`endsWith('.m3u8')` 认不出来 */
const HLS_URL = /\.m3u8(?:[?#]|$)/i;
/**
 * 从作品主体里挑一条视频直链，并收集同一路流的全部候选地址。
 *
 * H5 `photo/info` 没有 PC GraphQL 那个现成的 `photo.photoUrl`，只能按 amagi `KsPhoto`
 * 写明的分发规则自己挑：优先 `manifest.adaptationSet` 里平台标了 `defaultSelect` 的档位，
 * 没有 `manifest` 再回落单档的 `mainMvUrls`。
 *
 * **候选只收选中那一档的镜像**（`url` + `backupUrl`）和单档回落，不收其余档位：
 * 别的档位是另一份转码结果（`qualityType` / `width` / `fileSize` 逐档不同），
 * 混进来等于让下载层在换地址重试时悄悄改掉清晰度，而上传前那道体积闸门是按
 * 第一个答上来的候选算的。实测主地址落在 per-session 不透明主机上、`backupUrl`
 * 指向公网 `*.kwaicdn.com`，换路的需求选中档位自己就能满足。
 *
 * **HLS 地址一律剔除**：3 分钟以上的作品 manifest 只给 HLS（`url` 与 `backupUrl` 都以
 * `.m3u8` 结尾），而下载链路（`Base` / `download-pipeline` / `MediaTasks`）不校验内容类型，
 * 播放列表会被原样存成 `.mp4` 发出去。这些作品的 `mainMvUrls` 与选中档同为 `_b` 档，
 * 滤空后落过去不丢清晰度。
 *
 * 不剔除也不降权那个不透明主机：只知道它是 per-session，没有「解析不出来就必失败」
 * 这类实测依据（B站 PCDN 那条有），拿猜测去推翻平台自己签的主地址不如交给
 * 下载层的失败换路 —— 那边一次失败就会把该主机压到队尾。
 *
 * @param photo 作品主体
 * @returns `url` 是下载用的直链，取不到时是空串；`candidates` 按偏好排好，`url` 排第一
 */
const pickVideoSource = (photo) => {
    const representations = photo.manifest?.adaptationSet?.flatMap(set => set.representation ?? []) ?? [];
    const preferred = representations.find(item => item.defaultSelect) ?? representations[0];
    const candidates = [
        preferred?.url,
        ...(preferred?.backupUrl ?? []),
        ...photo.mainMvUrls.map(item => item.url)
    ].filter((url) => typeof url === 'string' && url.length > 0 && !HLS_URL.test(url));
    return { url: candidates[0] ?? '', candidates };
};
export default class KuaiShou extends Base {
    /**
     * 本次解析的内容形态，供统计埋点读取。
     * 本插件只解析视频，图集/单图会在下面提前返回，那时保持 undefined。
     */
    workType;
    constructor(e = {}, _Iddata) {
        super();
        this.e = e;
    }
    async parse(data) {
        const work = data.VideoData;
        const photo = work?.photo;
        // H5 这条响应没有 `visionVideoDetail.status`（那是 PC GraphQL 的字段），顶层 `result` 才是接口状态位
        if (work?.result !== 1 || !photo) {
            await this.e.reply('不支持解析的视频');
            return parseUnresolved(`快手作品状态不支持解析: ${String(work?.result)}`);
        }
        const pictureLabel = PICTURE_WORK_LABELS[photo.photoType];
        if (pictureLabel) {
            await this.e.reply('不支持解析的视频');
            return parseUnresolved(`快手${pictureLabel}作品暂不支持解析: ${photo.photoType}`);
        }
        /*
          `video_url` 两条支线都要用（评论卡的 share_url / HEAD 探测、以及视频下载本身），
          所以留在 fan-out 之前。上面两道早退和下面的解析提示同理。
        */
        const { url: video_url, candidates: videoCandidates } = pickVideoSource(photo);
        if (!video_url) {
            await this.e.reply('不支持解析的视频');
            return parseUnresolved(`快手作品取不到视频直链: ${photo.photoType}`);
        }
        this.workType = 'video';
        (Config.app.parseTip || Config.kuaishou.kuaishoutip) && await this.e.reply('检测到快手链接，开始解析');
        /*
          评论卡的两道闸门，和 fetch 用的是同一个数量值。
    
          `Config.kuaishou.comment` 在 `config/default_config/kuaishou.yaml` 和锅巴面板里
          一直都有（`guoba/schemas/kuaishou.ts`「快手评论解析」），但**没有任何代码读它** ——
          用户在面板上把它关掉，评论卡照发。键不存在时按 true 算，跟 yaml 的默认值一致，
          也就不会动到没配过这一项的用户。
    
          数量走 `kuaishouCommentLimit()`：面板把它注册成 `num(..., 0, 30)`，0 是选得出来的
          值、语义就是不发评论图，而旧实现那句 `numcomment || kuaishounumcomments || 5`
          会把 0 一路兜回 5。抖音、B站早就走这个 helper 了，快手是最后一个。
        */
        const commentLimit = kuaishouCommentLimit();
        const wantComment = Config.kuaishou.comment !== false && commentLimit > 0;
        let producedOutput = false;
        /**
         * 评论卡片支线：自己取评论与表情、自己探体积、自己渲染、自己发送。
         *
         * 取数必须留在这个闭包里：原来它在 `KuaishouData.GetData` 的 `Promise.all` 里，
         * 评论接口一挂那个 all 就 reject、`parse` 根本不会被调用 —— 下面 runMediaTasks
         * 的 allSettled 容错救不了 `parse` 之前就抛掉的取数，视频跟着一起不发。
         *
         * 探体积和渲染**必须跟着按序跑**：`VideoSize` 就是 `getHeaders()` 探回来的
         * `content-length`，把 HEAD 探测拆成另一条并发支线会让 Render 拿到还没探到的体积。
         * 能和视频下载并发的是「整条评论卡」，不是它内部的这几步。
         */
        const sendComment = wantComment
            ? async (signal) => {
                const [commentsPayload, emojiPayload] = await Promise.all([
                    fetchKuaishouWorkComments(data.photoId),
                    // 表情表拿不到就退成纯文字（抖音、小红书已经是这个行为），不该带走整张评论卡，也不值得发码等 110 秒、占验证单飞位
                    runWithRiskChallengeHandler(undefined, () => fetchKuaishouEmojiList()).catch((error) => {
                        kkkLogger.warn('[快手] 获取表情列表失败，降级为纯文字', error);
                        return undefined;
                    })
                ]);
                if (signal.aborted)
                    return;
                const emojiData = emojiPayload?.data;
                const emojiList = emojiData?.data?.visionBaseEmoticons?.iconUrls || emojiData?.visionBaseEmoticons?.iconUrls || {};
                const transformedData = Object.entries(emojiList).map(([name, path]) => {
                    return { name, url: `https:${path}` };
                });
                const CommentsData = comments(commentsPayload, transformedData, commentLimit);
                // 探不到体积就当未知（`0.00`）继续出卡：这一路只喂模板上的一个字段，裸抛会连整张评论卡一起带走。`maxRetries: 0` 同理 —— getHeaders 的重试不看状态码，默认 3 次会把一次 403 放大成 4 次请求 + 6 秒退避
                const videoheaders = await new Networks({ url: video_url, headers: kuaishouMediaHeaders(this.headers), maxRetries: 0 })
                    .getHeaders()
                    .catch((error) => {
                    kkkLogger.warn('[快手] 探测视频体积失败，评论卡按未知体积渲染', error);
                    return undefined;
                });
                if (signal.aborted)
                    return;
                const Size = videoheaders?.['content-length'] ? parseInt(videoheaders['content-length'], 10) : 0;
                const videoSizeInMB = (Size / (1024 * 1024)).toFixed(2);
                const img = await Render('kuaishou/comment', {
                    Type: '视频',
                    viewCount: photo.viewCount,
                    CommentsData,
                    // 契约要 number：模板里是 `CommentLength > 0` 这种数值比较，传字符串时 '0' > 0 为 false 而 '3' > 0 为 true，靠隐式转换蒙对不如直接给数字
                    CommentLength: CommentsData?.length ?? 0,
                    share_url: video_url,
                    VideoSize: videoSizeInMB,
                    likeCount: photo.likeCount,
                    AuthorAvatar: photo.headUrl
                });
                if (signal.aborted)
                    return;
                // 宿主 loader 把发送异常吞成 `{ error: [err] }`（TRSS-Yunzai fa0a404，lib/plugins/loader.js:492-496），空消息直接返回 false，所以「reply 有返回值」不等于发出去了，判据交给 wasMessageSent
                const replyResult = await this.e.reply(img);
                if (!signal.aborted && wasMessageSent(replyResult))
                    producedOutput = true;
            }
            : undefined;
        /** 视频下载支线：只依赖 `video_url`，不等评论卡渲染完；守卫超时 abort 的 signal 交给下载层，超时后不再下载也不再上传 */
        const sendVideo = async (signal) => {
            const sent = await downloadVideo(this.e, {
                video_url,
                title: {
                    timestampTitle: `tmp_${Date.now()}.mp4`,
                    originTitle: `${photo.caption || '快手作品'}.mp4`
                },
                headers: kuaishouMediaHeaders(this.headers),
                candidates: videoCandidates,
                // 键取响应里的 `photoId` 而不是 payload 上那个：后者是链接里的短 ID，同一作品的长短两种链接会各记一本地址簿
                resource: `kuaishou:${photo.photoId}:video`,
                // 快手默认关（主机名逐作品变化、按主机名缓存基本不命中），所以只认布尔真值，yaml 里的字符串脏值不该把它打开
                probeCdn: Config.kuaishou.kuaishouCdnProbe === true,
                signal
            });
            if (sent) {
                producedOutput = true;
                reportMedia({ kind: 'video' });
            }
        };
        await runMediaTasks({
            video: sendVideo,
            comment: sendComment
        }, {
            /*
              只放宽视频下载这一条。评论卡那条是「处理评论数据 + 一次 HEAD 探测 + 一次渲染」，
              60s 的默认兜底本来就够，跟着放宽只会让卡死的渲染多挂 9 分钟。
            */
            taskTimeoutMs: { video: VIDEO_DOWNLOAD_TIMEOUT_MS },
            onTaskFailure: ({ task, error }) => {
                const taskLabel = task === 'video' ? '视频下载与发送' : '评论图渲染与发送';
                kkkLogger.error(`[快手] ${taskLabel}任务失败`, error);
            }
        });
        if (!producedOutput)
            return parseUnresolved('快手作品没有产生可发送内容');
        return parseSucceeded();
    }
}
