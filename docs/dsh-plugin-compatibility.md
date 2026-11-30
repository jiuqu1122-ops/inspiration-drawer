# DSH 插件兼容性

当前内置 `@deepseek-ai/dsh` 版本为 `0.2.3-alpha.2`。该版本生成的 Cordis API 目录包含 120 个服务、751 个服务成员、100 个事件、1,408 个类型条目及 9 个继承的 Context 条目。目录跨主机、客户端、插件和多种运行配置。运行中注册的服务取决于当前配置和平台，可以通过 DSH 的 `cordis_inspect` 查询。

在「设置 → 插件 → 打开 DSH 工作台」启动同版本的官方 Web 运行时。它只监听本机回环地址，使用 DSH 自带浏览器认证。默认聊天模型通过灵感 Harness 钱包调用，当前适配器支持文本请求。会话、授权、工作区和插件安装以钱包账号为单位存放在各自的工作台配置中。登出灵感 Harness 时会停止该工作台。插件可按 DSH 自身流程安装。

| 接口领域 | 灵感 Harness 主界面 | DSH 兼容工作台 |
| --- | --- | --- |
| 会话与上下文 | 授权插件可读取当前会话基本信息、发送文本和接收本轮回复 | 使用官方 `session` 控制器、历史、附件、会话状态与事件 |
| 工作区与文件 | 使用当前会话绑定的目录、项目工具、Git、项目服务和回调，模块可按工作区替换 | 使用官方 `workspace`、`workspaceFiles`、会话工作目录与文件权限 |
| 设置、权限、凭据 | 沿用主界面的设置和授权，插件授权绑定安装版本 | 使用官方 `settings` 控制器、权限预设和工作台自己的凭据空间 |
| 任务、工作流、代理 | 主界面已有调度、工作流、团队、工具审批、项目运行结果与结束前复查 | 使用官方 `job` 控制器及已激活的任务、生命周期、计划、子智能体和用户交互服务 |
| 终端、进程和沙盒 | 使用主界面的本地工具和项目服务 | 使用官方 `terminal` 控制器，具体执行范围随 DSH 模式和授权变化 |
| 工具、技能、MCP、模型 | 可安装插件工具、加载技能和 MCP，并使用主界面钱包模型 | 使用官方工具注册、技能与 MCP 服务，默认模型接入当前钱包 |
| 插件配置与服务组合 | 模块页面可启停、排序和指定提供者，插件通过明确的扩展接口接入 | 使用官方 Cordis 配置、依赖注入、插件管理、生命周期和配置覆盖 |
| 界面、主题与浮层 | 原生配色、聊天与侧栏宽度、内置背景纹理、快捷入口、插件窗口和桌宠 | 使用同版本的官方 Web 插槽、主题、布局和客户端生命周期。依赖原版 DOM 的插件可在这里验收 |
| 远程访问与网关 | 内置插件窗口使用只限本机的插件入口和服务描述 | 本机兼容工作台提供官方 Typert 网关。其他设备接入需要单独配置 |
| Computer Use | Windows 发布流程编译并验证桌面助手已进入运行组件，操作受指定窗口与权限限制 | DSH 自带按平台加载的 Computer Use 插件，Windows 为实验性支持 |

原版 Web 插件对已有屏幕、素材、交互的改动应先在兼容工作台验收。要把这些效果放进灵感 Harness 主界面，需要针对原生组件和数据编写适配器。原生主题允许 `layout.chatWidth`、`layout.sidebarWidth` 及 `texture: "plain" | "paper" | "grid"`，任意自定义 DOM、脚本和服务替换在独立 DSH 工作台进行。原生桌宠聊天见 [桌宠聊天接口](desktop-plugin-chat.md)。

[DSH Typert 网关](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.2/docs/api-gateway.md) · [DSH Windows Computer Use](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.2/packages/experimental/cua-windows/README.md)
