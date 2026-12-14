# 大肥鱼换装版 · 分发与署名

版本 0.4.9-codex.49。本项目是社区改编，基于 [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 的 0.4.9 版本。发布页和再次分发请保留上游链接和以下署名。

## 代码和可执行程序

- 上游及本分支的项目源码沿用 [MIT](LICENSE)。保留 [Codex 适配参考项目及许可](CODEX-THIRD-PARTY-NOTICES.txt)。
- Windows 应用将语音库 [@andresaya/edge-tts 1.9.1](https://github.com/andresayac/edge-tts/tree/93f6dbc5905293402ebf4b6dc162d31f7e61136e) 编入程序。含该组件的组合程序按 GPL-3.0-only 分发。GPL v3 全文与各项运行依赖声明见 [RUNTIME-NOTICES.txt](RUNTIME-NOTICES.txt)。Electron 和 Chromium 的许可随绿色版提供。软件按现状提供，不附带担保。
- [下载这一版的项目源码](https://github.com/q3579338/dsh-pet/archive/refs/tags/bigfish-0.4.9-codex.49.zip)，或检出 [bigfish-0.4.9-codex.49](https://github.com/q3579338/dsh-pet/tree/bigfish-0.4.9-codex.49)。构建脚本、确切依赖版本和摘要见 `dsh-pet/scripts/`、`dsh-pet/package-lock.json` 及 [CODEX.md](https://github.com/q3579338/dsh-pet/blob/bigfish-0.4.9-codex.49/CODEX.md#从源码构建)。
- [下载原版语音库的 TypeScript 源码和依赖归档](https://github.com/q3579338/dsh-pet/releases/download/bigfish-0.4.9-codex.49/BigFish-0.4.9-codex.49-dependency-sources.zip)。包含与锁文件匹配的 27 份 npm 发行归档以及语音库源码。Electron [v43.3.0](https://github.com/electron/electron/tree/v43.3.0) 作为独立运行时提供。

## 图像、声音和其他资源

- 大肥鱼的角色原型「溟月」来自 [@上善无形](https://space.bilibili.com/4456176)，DeepSeek 女仆鲸鱼娘设计来自 [@ZipZipPipe](https://space.bilibili.com/4168597)。原版动画、提示词和相关素材沿用[上游项目声明](https://github.com/PC2005-cloud/dsh-pet#许可)和[形象授权原文](https://www.bilibili.com/opus/1247156596114456581)。本分支根据原动作改编了午夜小黑裙、焦糖咖啡馆及月鲸睡衣，各 114 段，形象和改编沿用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)，须署名、非商业使用并按相同方式共享。
- 小黄鸡、斑点狗、麦晓雯及其他扩展角色作为独立资源提供。麦晓雯和 17 个扩展为《三角洲行动》主题的社区作品，与游戏官方无隶属关系。相关名称、角色设计及商标权利归相应权利人。代码许可不授予这些资产的商业使用权，未取得或承诺第三方形象的官方授权。
- Windows 公开版通过系统字体显示文字。已安装上首软糖体的用户可沿用原字形，否则按系统字体栈回退。上游历史版本包含的字体权利归原厂商，公开版 Windows 包不附该 TTF。
- 在线语音和模型服务由各服务商提供，用户需自行具备可用的账号或权限，遵守相应使用条款。程序不含作者账号或额度。
