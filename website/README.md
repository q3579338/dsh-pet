# 大肥鱼独立站

[pet.satloot.com](https://pet.satloot.com/) 使用静态 HTML、CSS 和 JavaScript。站点预览复用桌宠的换装图与透明 WebM，无法在浏览器显示透明视频时改用 WebP。示例台词在本地切换，无需登录或调用模型。

在仓库根目录使用 Node.js 24 执行 `node website/build.mjs`。构建会将必要资源复制到 `website/public/`，静态服务器应以该目录为根。发布时用新目录构建，服务器需支持 WebM、WebP 和 HTTP Range。页面通过 GitHub Releases 下载，更新发行版时同时核对构建脚本内的版本、安装包大小、文件名和校验值。

网页仅包含大肥鱼换装版介绍。上游项目的站点和部署脚本保留在原来的 `site/` 目录。图像及依赖的使用条件见[分发说明](../DISTRIBUTION.md)。
