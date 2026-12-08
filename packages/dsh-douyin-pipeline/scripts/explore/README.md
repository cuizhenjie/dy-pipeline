# 重建作品搜索工作区

工作台直接加载采集助手的 `src/components/workspace/ExploreWorkspace.tsx`。搜索用户与内容、热点榜、分页、用户主页、作品详情、评论、交互确认、播放器、下载对话框和视频解析面板均来自该组件及其依赖。默认极简主题与原版一致。

本次构建使用上游提交 `75c10680165b85cfb6c67337207e1191e40db031`、上游锁文件安装的依赖和 esbuild 0.28.2。先在对应采集助手源码目录运行 `npm ci`。如构建环境未包含指定版本的 esbuild，可在单独的工具目录中安装它，再从管道根目录运行下列命令。

```sh
npm install --prefix /tmp/explore-build-tools --no-save esbuild@0.28.2
ESBUILD_HOME=/tmp/explore-build-tools node dsh-douyin-pipeline/scripts/build-explore.mjs /path/to/DouyinDataReview
```

插件发布时携带 `dashboard/explore/` 三个静态文件及 `licenses/explore.txt`。终端用户只需已配置的本地采集助手，首次打开页面即可加载界面。构建器仅在原版的本地采集传输和模型配置读取处接入工作台，更新上游时会检查这些接口。工作台同源子页面隔离原版主题和 React Native Web 样式，搜索请求经工作台会话和管道服务发送。单条下载使用原版清晰度和音轨选择器，选定的每个文件均从同一准备任务归入素材库。音画分离在桌面端分别保存，在浏览器中保存为 ZIP。图集和批量下载沿用原版 ZIP 流程。


构建时使用 Git 将 `search-state.patch` 应用到上游组件的临时副本。提交关键词、作品链接、用户主页或热榜词时，工作区立即清除旧结果并释放相关会话。加载更多失败时仍可查看已成功加载的页面。

安装 Chrome 后可运行界面验收。此脚本创建临时本机工作台，模拟两个搜索类别、分页、详情、取消下载、四种下载方式、图集、导航和退出。搜索用例涵盖提交失败、取消和超时，并检查旧列表、分页及热榜请求。附加 `--desktop` 可验证桌面端分轨保存。浏览器拦截全部外网请求。可用 `CHROME_PATH` 指定 Chrome，可用 `EXPLORE_SCREENSHOT` 保存页面截图。

```sh
node dsh-douyin-pipeline/scripts/explore/acceptance.mjs /path/to/DouyinDataReview
```
