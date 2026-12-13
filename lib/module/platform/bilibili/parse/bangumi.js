import { EPISODE_SELECTION_PAGE_SIZE, EPISODE_SELECTION_TTL_SECONDS } from '../../common/episode-selection.js';
/**
 * 组装 `bilibili/bangumi` 契约要的完整数据。不标返回类型，让 Render 调用点拿契约校验字面量形状。
 * Link / newEP / seasonID / Copyright / length 模板没有消费者，照实填、不造数据。
 * @param result 番剧信息接口的 `result`
 * @param options `selectionMode` 决定海报上的操作提示，`posterPage` 是这张海报画第几页（从 1 起）
 */
export const buildBangumiPayload = (result, options) => {
    const stat = result.stat ?? {};
    return {
        mainCover: result.cover ?? '',
        Title: result.title ?? '',
        Actors: result.actors ?? '',
        Evaluate: result.evaluate ?? '',
        Link: result.link ?? '',
        Styles: result.styles ?? [],
        subtitle: result.subtitle ?? '',
        seasonID: Number(result.season_id) || 0,
        Copyright: '',
        newEP: {
            desc: result.new_ep?.desc ?? '',
            id: Number(result.new_ep?.id) || 0,
            is_new: Number(result.new_ep?.is_new) || 0,
            title: result.new_ep?.title ?? ''
        },
        Stat: {
            coins: stat.coins ?? 0,
            danmakus: stat.danmakus ?? 0,
            favorite: stat.favorite ?? 0,
            favorites: stat.favorites ?? 0,
            follow_text: stat.follow_text ?? '',
            likes: stat.likes ?? 0,
            reply: stat.reply ?? 0,
            share: stat.share ?? 0,
            views: stat.views ?? 0,
            vt: stat.vt ?? 0
        },
        UPInfo: result.up_info,
        Staff: result.staff,
        // 接口按集数升序返回，模板要最新在前；集号先按原序钉死，倒序后才不会被推算反
        Episodes: (result.episodes ?? []).map((episode, index) => ({
            episode: index + 1,
            // 模板拿 bvid 当 key，取不到时退回仍唯一的 ep_id
            bvid: episode.bvid || String(episode.ep_id),
            cover: episode.cover ?? '',
            link: episode.link || episode.short_link || '',
            long_title: episode.long_title ?? '',
            pub_time: Number(episode.pub_time) || 0,
            badge: episode.badge ?? '',
            badge_info: {
                bg_color: episode.badge_info?.bg_color ?? '',
                bg_color_night: episode.badge_info?.bg_color_night ?? '',
                text: episode.badge_info?.text ?? episode.badge ?? ''
            }
        })).reverse(),
        length: (result.episodes ?? []).length,
        timeoutSeconds: EPISODE_SELECTION_TTL_SECONDS,
        selectionMode: options.selectionMode,
        posterPage: options.posterPage,
        posterPageSize: EPISODE_SELECTION_PAGE_SIZE
    };
};
