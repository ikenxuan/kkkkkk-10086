> [!IMPORTANT]
>
> ### 该插件仅为小范围使用，暂无上架插件库意图
>
> 原作者主开发重心已迁至 [Karin](https://github.com/KarinJS/Karin) 版本（[ikenxuan/karin-plugin-kkk](https://github.com/ikenxuan/karin-plugin-kkk)）。
> 云崽版（本仓库）现由社区开发者维护，并已完成 TypeScript 重写；遇到问题请及时提 Issue。

🦄 _**kkk插件（yunzai） 是面向 [Miao-Yunzai](https://github.com/yoimiya-kokomi/Miao-Yunzai)、[TRSS-Yunzai](https://github.com/TimeRainStarSky/Yunzai) 与 [JiuLi](https://github.com/HL-z7/JiuLi) 的多平台解析插件，支持抖音、B站、快手、小红书的内容解析与推送。更多信息请移步[文档](https://ikenxuan.github.io/kkkkkk-10086)**_<img src="https://media.giphy.com/media/mGcNjsfWAjY5AEZNw6/giphy.gif" width="50">

![Nodejs](https://img.shields.io/badge/-Node.js-3C873A?style=flat&logo=Node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/-TypeScript-3178C6?style=flat&logo=typescript&logoColor=ffffff)
[![GitHub stars](https://img.shields.io/github/stars/ikenxuan/kkkkkk-10086)](https://github.com/ikenxuan/kkkkkk-10086/stargazers)
[![GitHub forks](https://img.shields.io/github/forks/ikenxuan/kkkkkk-10086)](https://github.com/ikenxuan/kkkkkk-10086/network)

[![GitHub License](https://img.shields.io/github/license/ikenxuan/kkkkkk-10086)](https://github.com/ikenxuan/kkkkkk-10086/blob/master/LICENSE)
[![GitHub Release](https://img.shields.io/github/v/release/ikenxuan/kkkkkk-10086)](https://github.com/ikenxuan/kkkkkk-10086/releases)
[![问题反馈](https://img.shields.io/badge/%E9%97%AE%E9%A2%98%E5%8F%8D%E9%A6%88-795874649-blue)](https://qm.qq.com/q/JqU2EbMeAu)

# [点击立即阅读插件文档](https://ikenxuan.github.io/kkkkkk-10086/) 📖

## 安装插件 📦

请先准备 [Miao-Yunzai](https://github.com/yoimiya-kokomi/Miao-Yunzai)、[TRSS-Yunzai](https://github.com/TimeRainStarSky/Yunzai) 或 [JiuLi](https://github.com/HL-z7/JiuLi)。插件要求 Node.js 24 及以上版本，推荐使用 pnpm 9.15.9。

普通用户应安装已经编译完成的 `master` 或 `preview` 分支，不需要在本地执行构建。请在 **Yunzai 根目录**任选一个版本安装。

### 预览版（开发版构建产物）

`preview` 会在 `dev` 更新并通过检查后自动构建，功能更新最快，但可能包含尚未进入正式版的改动。

```bash
git clone --depth=1 --branch preview https://github.com/ikenxuan/kkkkkk-10086.git ./plugins/kkkkkk-10086
pnpm install
```

### 稳定版（正式发布构建产物）

`master` 只在 `dev` 上正式版的发布 PR 合并后更新（beta 预发布不会推送到这里），适合希望优先保持稳定的用户。

```bash
git clone --depth=1 --branch master https://github.com/ikenxuan/kkkkkk-10086.git ./plugins/kkkkkk-10086
pnpm install
```

安装或更新依赖后重启 Yunzai。后续可使用主人命令 `#kkk更新` 更新当前安装分支；依赖发生变化时，请再次在 Yunzai 根目录执行 `pnpm install`。

### 切换已安装的分支

上面的安装命令带了 `--depth=1 --branch xxx`，克隆出来的是**浅克隆 + 单分支**，git 只跟踪你当初选的那一条分支，所以直接 `git checkout master` 会报：

```
error: pathspec 'master' did not match any file(s) known to git
```

先进入**插件目录**。以下以 `master` 为例；换成其他分支时，把每一处目标分支名替换为要切换的分支。按顺序手工执行，任何一步失败都停止：

```bash
cd ./plugins/kkkkkk-10086
```

先检查工作区：

```bash
git status --short
```

有修改、未跟踪文件或命令失败就停止；自行处理后重新检查，只有检查成功且无输出才能继续。

检查通过后执行：

```bash
git remote set-branches --add origin master
```

上一步成功后才执行：

```bash
git fetch --depth=1 origin master
```

上一步成功后才检查本地目标分支：

```bash
git branch --list master
```

检查失败就停止；只有成功且无输出才代表本地目标不存在。

以下两种情况只执行符合条件的一条，失败就停止，不能再试另一条：

**本地已有 `master` 时，只切换已有分支：**

```bash
git checkout master
```

**本地没有 `master` 时，才新建跟踪分支：**

```bash
git checkout --track -b master origin/master
```

切换已有分支不等于更新到远端最新。本地提交历史和已有分支的 upstream 保持原样；upstream 未配置或指向其他分支时不自动设置或修正，需自行检查处理。

然后回到 **Yunzai 根目录**装一次依赖，再重启 Yunzai：

```bash
pnpm install
```

> [!NOTE]
>
> 你自己的配置不会丢：构建分支只跟踪 `config/default_config`，`config/config/` 和 `data/` 都不在版本控制里，切分支不会动它们。

> [!TIP]
>
> `#kkk更新` 只会更新当前安装的分支，不会自动修复已有分支缺失或错误的 upstream。

切到源码分支（`dev`）用的是同一套命令，但源码分支不含 `lib/`，切过去必须自己构建才能运行，见下面的开发说明。

### 各分支的版本号

| 分支 | 版本号形如 | 什么时候变 |
| --- | --- | --- |
| `master` | `2.42.0` | 正式版发布时 |
| `preview` | `2.42.1-rc.3` | `dev` 每次推送并通过检查后 |
| `dev` | `2.42.0` 或 `2.43.0-beta.1` | 发布 PR 合并时 |

- 核心版本号相同时：正式版 > `rc` > `beta`。例如 `2.42.0` > `2.42.0-rc.6` > `2.42.0-beta.1`。
- `rc` 后面的数字只增不减，新的正式版发布后从头计数。
- `beta` 只在 GitHub Releases 里标为 Pre-release，不推送到任何安装分支。
- `#kkk更新` 只更新当前安装的分支；更新提醒默认也只看它，可在锅巴「额外提醒的渠道」里另外订阅其他分支。

## WebUI

- **支持宿主**：仅支持 [QQBot-Web-Adapter](https://gitcode.com/wind-trace/QQBot-Web-Adapter) 与 [guoba-plugin-next](https://github.com/cchanlan/guoba-plugin-next)。旧版 Guoba-Plugin 继续保留原有 Vue 配置页面，设置项与 WebUI 同步维护。
- **启用方式**：首次启用需重启 bot，重启后在宿主导航栏打开「kkk 配置」。
- **两层鉴权**：先通过宿主自身登录，再在「kkk 配置」页使用 API 服务密钥（`app.yaml` 中的 `APIServerAuthKey`）登录。登录会话保持 7 天，bot 重启不掉线；修改或重新生成 `APIServerAuthKey` 后，所有已登录页面立即失效。
- **鉴权边界**：锅巴二级密码不覆盖本页；QQBot 关闭登录（`login.enabled: false`）时宿主侧放行，但本页仍需输入 API 服务密钥。

## 开发说明 🛠️

仓库采用“源码分支 → 构建分支”的发布方式：

| 源码分支 | 构建分支 | 用途 |
| --- | --- | --- |
| `dev` | `preview` | 日常开发；每次推送后由 Actions 检查、构建并发布预览版 |
| `dev` | `master` | 正式发布；release-please 的正式版发布 PR 合并后构建并发布稳定版（beta 只出 Pre-release） |

`dev` 保存 TypeScript、React 模板与构建配置；`preview` 和 `master` 只保存运行所需文件及生成后的 `lib/`。请勿直接修改构建分支。

> [!NOTE]
>
> `master` 在重写前是 JavaScript 源码线，源码提交停在 2026-07-28，那批源码已在 `735910e` 清理（历史仍可取回）。它现在改作发布分支：发版后由 Actions 把编译产物推到 `master`。源码请一律以 `dev` 为准。

### 获取开发源码

在 Yunzai 根目录执行：

```bash
git clone --branch dev https://github.com/ikenxuan/kkkkkk-10086.git ./plugins/kkkkkk-10086
pnpm install
pnpm --dir ./plugins/kkkkkk-10086 check
```

`pnpm check` 会依次执行代码风格检查（oxlint + eslint）、源码 / 模板 / 渲染契约 / 测试 / WebUI 类型检查、完整构建、运行时依赖审计，最后跑单元测试（vitest）和契约测试（node --test）。开发期间如需持续编译，可运行：

```bash
pnpm --dir ./plugins/kkkkkk-10086 build:watch
```

提交开发改动前请再次运行 `pnpm check`。`lib/` 等生成目录不会提交，由 GitHub Actions 重新构建；`tests/**` 随源码一起提交，`pnpm check` 会跑其中的单元测试与契约测试。

## 贡献者 🌟

感谢所有为 **kkk插件（yunzai）** 做出贡献的开发者。

[![贡献者](https://contributors-img.web.app/image?repo=ikenxuan/kkkkkk-10086)](https://github.com/ikenxuan/kkkkkk-10086/graphs/contributors)

![Alt](https://repobeats.axiom.co/api/embed/3396f5ddc7a64da4b9089a4193c2cb3ba40588f7.svg 'Repobeats analytics image')

[![Star History Chart](https://api.star-history.com/svg?repos=ikenxuan/kkkkkk-10086&type=Date)](https://star-history.com/#ikenxuan/kkkkkk-10086&Date)

## 免责声明 ❗

> [!CAUTION]
>
> **未经同意，禁止将本项目的开源代码用于任何商业目的。因使用本项目产生的一切问题与后果由使用者自行承担，项目开发者不承担任何责任。**

我们保留随时修改本免责声明的权利，修改后立即生效。

## 鸣谢 😊

**业务站点**

- [www.douyin.com](https://www.douyin.com) & [www.bilibili.com](https://www.bilibili.com) & [www.kuaishou.com](https://www.kuaishou.com) & [www.xiaohongshu.com](https://www.xiaohongshu.com)

本项目的开发参考了以下开源项目部分代码，排名不分先后

**部分代码借鉴**

- [xfdown/xiaofei-plugin](https://gitee.com/xfdown/xiaofei-plugin)
- [ikechan8370/chatgpt-plugin](https://github.com/ikechan8370/chatgpt-plugin)
- [kyrzy0416/rconsole-plugin](https://gitee.com/kyrzy0416/rconsole-plugin)
- [think-first-sxs/reset-qianyu-plugin](https://gitee.com/think-first-sxs/reset-qianyu-plugin)
- [yeyang52/yenai-plugin](https://github.com/yeyang52/yenai-plugin)
- [XasYer/Shiranai-Plugin](https://github.com/XasYer/Shiranai-Plugin)
- ...

**TypeScript 工程结构参考**

- [KaguyaJs/Yunzai-DF-Plugin](https://github.com/KaguyaJs/Yunzai-DF-Plugin) —— 本项目从 JavaScript 迁移到 TypeScript 时，工程结构（构建产物布局、ESM 出口、类型组织方式）参考了该项目
- [KaguyaJs/TRSS-Yunzai-Types](https://github.com/KaguyaJs/TRSS-Yunzai-Types) —— 宿主全局声明，本项目以 `@types/trss-yunzai` 别名安装

**接口文档与加密参数算法**

- [ikenxuan/amagi](https://github.com/ikenxuan/amagi)

**友情链接**

- Miao-Yunzai ☞ [**GitHub**](https://github.com/yoimiya-kokomi/Miao-Yunzai) | [**Gitee**](https://gitee.com/yoimiya-kokomi/Miao-Yunzai)
- TRSS-Yunzai ☞ [**GitHub**](https://github.com/TimeRainStarSky/Yunzai) | [**Gitee**](https://gitee.com/TimeRainStarSky/Yunzai)
- Yunzai-Bot 插件库 ☞ [**GitHub**](https://github.com/yhArcadia/Yunzai-Bot-plugins-index) | [**Gitee**](https://gitee.com/yhArcadia/Yunzai-Bot-plugins-index)
- ~~Lain-plugin ☞ [**GitHub**](https://github.com/Loli-Lain/Lain-plugin) | [**Gitee**](https://gitee.com/Zyy955/Lain-plugin)~~
- icqq 协议 ☞ [**GitHub**](https://github.com/icqqjs/icqq)
- Karin 框架 ☞ [**GitHub**](https://github.com/Karinjs/Karin) | [**文档**](https://karin.fun)
