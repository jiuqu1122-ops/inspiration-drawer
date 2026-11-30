# 在灵感 Harness 中适配 DSH 插件

插件在灵感 Harness 主界面使用现有会话、项目、模型、设置和应用数据。插件可以提供主侧栏入口、插件页面、工作区模块、原生主题及桌宠。内嵌插件页面调用 `uiWorkspace.startSession` 时，会打开灵感 Harness 的聊天草稿。

| DSH 能力 | 灵感 Harness 原生接口 |
| --- | --- |
| 会话、模型与上下文 | 会话列表、当前状态、分页历史、创建、打开、改名、归档、恢复、发送文本、停止生成及切换模型 |
| 工作区与文件 | 查找项目、关联已有项目、读取目录及搜索或读取项目文件 |
| 设置、布局与导航 | 查看权限、应用主题、调整工作区模块顺序、打开原生页面 |
| 任务、终端与工具 | 查看和管理本机自动化任务、通过会话权限使用终端、读取 MCP 服务及工具状态 |
| 工作区模块 | 画布、抽屉、便签、日历与日程、CMF 各有独立服务 |
| 界面入口 | 主侧栏、工作区右栏、聊天输入区和添加菜单。主侧栏可打开插件自己的面板 |
| 桌宠 | 自定义动画及透明置顶窗口，支持拖动、原生会话状态及桌宠聊天。插件可按授权访问桌宠聊天桥接 |

适配时将上游服务调用映射到对应的原生服务，详细签名见 [原生插件接口](workbench-module-api.md)。依赖 DSH Web 私有 DOM、任意插槽、服务热替换、上游事件网关或第三方角色资源的插件，需要按具体功能编写适配并验证。Computer Use 有现有 Windows 助手和应用授权，通用插件桥接仍未开放。

## 主窗口主题组件

已启用的插件可在 `dsh.drawer.themeViews` 以位置名声明 HTML 片段。用户在「设置 → 外观 → 主题组件」选择插件及其安装版本，选择「关闭」或停用插件会卸载组件。卡片、侧栏及待机画面随原生页面显示。每个位置有独立的脚本和样式作用域。

| 位置 | 原生界面 |
| --- | --- |
| intro | 主窗口开场，可跳过。完成时调用 `parent.postMessage({type:'drawer-theme-finished'}, '*')` |
| sidebar、logo | 展开的侧栏底部、聊天页右上角 |
| avatar、profile | 账户按钮头像、打开账户菜单时的档案卡 |
| composer | 原生输入框上沿，可交互。在 `drawer-theme-state` 事件中读取 `event.detail.busy` |
| idle | 空闲的新会话欢迎页 |

```json
{"dsh":{"drawer":{"version":1,"themeViews":{"sidebar":"<img style='width:100%;height:100%;object-fit:contain' src='{{asset:assets/sidebar.png}}'>"}}}}
```

包内媒体以 `{{asset:相对路径}}` 引用。自带脚本与样式使用内联形式。已安装的 `dsh-theme-holo@1.0.10` 自带七处映射，开场和档案卡使用本机包中的原版函数，角色素材从本机安装目录加载。

[DSH Typert API](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.2/docs/api-gateway.md)

桌宠的 `idle.file` 与 `active.file` 可以指向包内 WebM 视频，单文件最大 4 MiB。待机和聊天忙碌时循环播放，点击时播放一次。桌宠适配包可以直接使用待机和交互视频。
