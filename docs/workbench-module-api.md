# 灵感 Harness 原生模块接口

在插件的 `package.json` 中声明需要访问的模块。用户在「设置 → 插件 → 已安装」逐项授权，授权绑定插件名称和安装版本。

```json
{
  "dsh": {
    "drawer": {
      "version": 1,
      "moduleApi": ["canvas", "drawer", "notes", "calendar", "cmf"]
    }
  }
}
```

| 声明 | Cordis 服务 | 可读取的数据 | 打开目标 |
| --- | --- | --- | --- |
| `canvas` | `drawerCanvas` | 画布清单。`current(ctx)` 返回当前画布标识、节点总数及前 100 个节点摘要 | 可传画布 ID |
| `drawer` | `drawerLibrary` | 素材名称、类型、ID 和文件夹 ID | 打开抽屉 |
| `notes` | `drawerNotes` | 已打开便签的名称、标识、类型和模式 | 打开便签页 |
| `calendar` | `drawerCalendar` 或 `drawerSchedule` | 日程标题、日期、时间、优先级和完成状态 | 可传 `YYYY-MM-DD` |
| `cmf` | `drawerCmf` | 当前工程的材料和工艺信息。`current(ctx)` 返回工程名称及部件、材质、视图数量 | 打开 CMF 工作台 |

各服务的 `version` 均为 `1`。`list(ctx, options)` 支持 `query`、`offset` 和 `limit`，每页 1 至 100 条，返回 `{ items, nextOffset }`。日历和日程另外支持 `from` 和 `to` 日期。`get(ctx, id)` 返回对应记录。便签服务可读取当前打开便签的文字和日程。`open(ctx, target?)` 返回 `{ opened }`，工作区停用或替换原生模块时返回 `false`。

```js
export const inject = ['drawerCanvas', 'drawerSchedule'];

export async function readWorkspace(ctx) {
  const canvas = await ctx.drawerCanvas.current(ctx);
  const schedule = await ctx.drawerSchedule.list(ctx, { from: '2026-11-30', to: '2026-11-30' });
  return { canvas, schedule };
}
```

CMF 材质查询读取已打开的工程，首次打开前 `current` 返回 `null`。

## 会话、工作区与主界面

以下服务也通过 `dsh.drawer.moduleApi` 逐项申请。调用形式为 `ctx.服务.操作(ctx, { 参数 })`。参数中的 `id` 在支持省略时使用当前会话。

| 声明 | Cordis 服务 | 操作 |
| --- | --- | --- |
| `sessions` | `drawerSessions` | `list({ query?, offset? })`、`current()`、`create({ title? })`、`open({ id })`、`rename({ id, title })`、`archive({ id })`、`listArchived({ offset? })`、`restore({ id })`、`history({ id, beforeCreatedAt?, beforeId? })`、`prompt({ id?, text })`、`stop({ id? })` |
| `workspaces` | `drawerWorkspaces` | `list()`、`current({ id? })`、`bind({ id?, name })`、`unbind({ id? })` |
| `workspaceFiles` | `drawerWorkspaceFiles` | `list({ id?, path? })`、`read({ id?, path })`、`search({ id?, path?, mode, query })` |
| `settings` | `drawerSettings` | `getAppearance()`、`selectTheme({ id })`、`applyTheme({ theme })`、`getModuleLayout()`、`setModuleOrder({ order })`、`getPermission({ id })` |
| `jobs` | `drawerJobs` | `list()`、`run({ id })`、`pause({ id })`、`resume({ id })` |
| `terminal` | `drawerTerminal` | `list({ id? })`、`start({ id?, command })`、`read({ id?, terminalId, offset?, count? })`、`send({ id?, terminalId, text })`、`stop({ id?, terminalId })` |
| `tools` | `drawerTools` | `list()`、`listMcpServers()` |
| `models` | `drawerModels` | `list()`、`current({ id? })`、`select({ id?, model })` |
| `ui` | `drawerUi` | `current()`、`open({ page })` |

`prompt` 接受消息后返回 `conversationId` 和 `assistantMessageId`，结果在原生会话中查看。项目文件接口接受相对路径，搜索模式为 `files` 和 `text`。终端使用所选会话的权限。程序通过已安装插件版本的 Cordis 身份验证每次授权。

## 注册主侧栏入口

在 `dsh.drawer.entries` 中使用 `placement: "rail"`。入口可以用 `prompt` 打开未发送的原生聊天草稿，或者用 `panel` 打开本插件注册的页面。

```json
{
  "id": "material-check",
  "label": "材料检查",
  "placement": "rail",
  "prompt": "检查当前工程的材料和工艺。"
}
```
