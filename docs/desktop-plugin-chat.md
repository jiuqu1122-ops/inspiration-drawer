# 桌宠聊天接口

在插件的 `package.json` 中声明 `dsh.drawer`，并在插件设置里由用户开启「启用桌宠聊天」。授权对应当前安装版本。

```json
{
  "dsh": {
    "drawer": {
      "version": 1,
      "desktopChat": true
    }
  }
}
```

在插件服务端的 `inject` 中加入 `drawerDesktopChat`。用户在自己的桌宠窗口点击发送或按 Enter 时，从服务端提交文本，再把本次回复显示在原浮窗里。

```js
export const inject = ['drawerDesktopChat'];

export async function sendPetMessage(ctx, text) {
  return await ctx.drawerDesktopChat.send(ctx, text);
}
```

- `text` 需为 1 至 12000 个字符的非空文本。主聊天使用当前会话、模型、工作区和权限。用户在主聊天中的审批流程同样适用。
- 返回 `{ status, text }`。`status` 为 `completed`、`cancelled`、`busy` 或 `error`，`text` 是本次最终回复或可显示的状态说明。每个插件同一时间可提交一条请求。
- 「允许读取会话信息」单独授权，可随时关闭。`await ctx.drawerDesktopChat.getContext(ctx)` 在授权后返回 `{ conversationId, model, workspace, permission, busy }`。`model` 和 `workspace` 未设置时为 `null`。宿主尚未就绪时返回 `null`。读取接口只返回当前会话的这五项信息。
- 首次启用后从浮窗发送一条短消息，确认主聊天收到该消息，且最终回复回到发起请求的浮窗。旧版 DSH 桌宠需要把原来的发送和回复处理接到这个接口上。
- `dsh.drawer.desktopPet` 用于声明宿主透明浮窗和动画素材，`dsh.drawer.entries` 用于声明聊天输入区、工作区右栏和命令菜单的快捷入口。创建聊天快捷入口时，安装回执会显示声明的位置。
