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

各服务的 `version` 均为 `1`。`list(ctx, options)` 支持 `query`、`offset` 和 `limit`，每页 1 至 100 条，返回 `{ items, nextOffset }`。日历和日程另外支持 `from` 和 `to` 日期。`open(ctx, target?)` 返回 `{ opened }`，工作区停用或替换原生模块时返回 `false`。用户操作插件按钮时调用 `open`。

```js
export const inject = ['drawerCanvas', 'drawerSchedule'];

export async function readWorkspace(ctx) {
  const canvas = await ctx.drawerCanvas.current(ctx);
  const schedule = await ctx.drawerSchedule.list(ctx, { from: '2026-11-30', to: '2026-11-30' });
  return { canvas, schedule };
}
```

这些接口提供摘要、列表和导航。原素材、便签正文、付费模型和数据写入由对应功能独立处理。CMF 材质查询读取已打开的工程，首次打开前 `current` 返回 `null`。
