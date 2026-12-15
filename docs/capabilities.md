# 微信助手能力审查

基线为 agent-wechat 4.7.1。此页由 `pnpm audit:wechat` 校验，用 `node --import tsx scripts/audit.ts --write` 更新。
静态归类说明有哪些入口。实际能否调用还取决于微信账号、客户端、聊天接入范围和实时返回。模拟测试无法证明真人已收到消息。

## 从场景查入口

| 场景 | 入口 | 范围 |
| --- | --- | --- |
| 找聊天与历史 | wechatagent_chats、wechatagent_history | 接入范围内可按聊天主动查阅。用短引用 ref 定位消息。当前提问与所选历史消息分别核对。 |
| 会话和发言人 | wechatagent_chats、消息及通话事件 | 用 wechatId 识别发言账号并精确查找好友或群成员，chat 指定目标会话。记忆由 Coopanion 管理。 |
| 发送 | wechatagent_send | 自主联系用 chat，原聊天用 ref。目标与来源分别记录。文字和媒体使用相同的回执机制。 |
| 联系人与朋友圈 | wechatagent_native、wechatagent_job | 自主查看和处理好友申请，发布自己的朋友圈。群管理等账号操作由桌宠按实际情况判断。 |
| 电脑和付款 | 桌宠及外部应用 | 桌宠理解意图和约定，原应用负责身份验证。 |
| 微信登录和账号维护 | 本机面板或托管服务 | 不提供登录密钥、令牌与服务控制工具。 |

## 发送请求

七类请求都经过同一发送记录和回执查询。成员提醒、行内位置与引用属于文字字段。全体提醒由原生入口提供，仍受微信自身的群权限约束。媒体协议没有文字引用字段。

| 上游类型 | 日常入口 kind | 说明 |
| --- | --- | --- |
| NativeTextSendRequest | text | 文字可同时引用并 @ 多人。 |
| ShareSendRequest | share、music | 按聊天和内容核对目标。 |
| PatSendRequest | pat | 按聊天和内容核对目标。 |
| ContactCardSendRequest | contact_card | 按聊天和内容核对目标。 |
| GroupNoteSendRequest | group_note | 按聊天和内容核对目标。 |
| StickerSendRequest | sticker | 按聊天和内容核对目标。 |
| MediaSendRequest | image、file、voice、video | 日常使用附件句柄。上传源编号、清晰度等参数走原生入口。 |

## 实时通话

协议包含 13 种控制命令、3 种媒体命令和单独的握手。WebSocket 的每条指令单独核对，不能由 HTTP 路由数量推断。

| 命令 | 模型工具或内部用途 |
| --- | --- |
| `call.hello` | 握手 |
| `call.ready` | 协商音视频 |
| `call.dial` | wechatagent_dial · 好友或群聊 |
| `call.join` | wechatagent_invitation · join |
| `call.answer` | wechatagent_invitation · join |
| `call.reject` | wechatagent_invitation · reject |
| `call.cancel` | wechatagent_invitation · leave |
| `call.hangup` | wechatagent_invitation · leave |
| `call.invite` | wechatagent_call · invite |
| `call.mute` | wechatagent_call · mute |
| `call.camera` | wechatagent_call · video |
| `call.watch` | wechatagent_call · watch |
| `call.clear_audio` | 打断语音 |
| `call.clear_video` | 切换画面清除旧帧 |
| `media.attach` | 绑定本次通话 |
| `track.start` | 确认媒体轨道 |
| `video.request_keyframe` | 恢复接收视频后刷新关键帧 |

## HTTP 接口

共 166 条。原生工具分发 131 条，内置 14 条，本机维护 21 条。方法和路径见[原生接口清单](native-operations.md)。
下方按接口用途分类。桌宠自行判断何时使用当前账号的原生工具。技术边界包括真实账号和会话的绑定、设备状态，以及原应用的要求。

### system（1）

`health`

### contacts（21）

`getAvatar`、`refreshAvatar`、`contactLabels`、`createContactLabel`、`refreshContactLabels`、`deleteContactLabel`、`renameContactLabel`、`contactMutationByKey`、`contactRequests`、`sendContactRequest`、`deleteContactRequest`、`contactRequest`、`acceptContactRequest`、`syncContacts`、`listContacts`、`lookupContacts`、`removeContact`、`getContact`、`updateContact`、`refreshContact`、`searchContacts`

### accounts（6）

`getCapabilities`、`getAccountSchema`、`getAccountSettings`、`updateAccountSettings`、`getAccountStorage`、`sync`

### stickers（16）

`listCustomStickers`、`addCustomSticker`、`removeCustomSticker`、`getCustomSticker`、`moveCustomSticker`、`stickerCollections`、`downloadSticker`、`stickerPacks`、`stickerPack`、`removeStickerPack`、`addStickerPack`、`stickerPackItems`、`stickerPackItem`、`createStickerPreparation`、`getStickerPreparation`、`syncStickers`

### messages（19）

`createMessageDownload`、`previewMessageDownload`、`cancelMessageDownload`、`getMessageDownload`、`getMessageDownloadContent`、`forwardMessages`、`forwardByKey`、`searchMessages`、`getMessage`、`getMessageArticle`、`recallMessage`、`acceptTransfer`、`refuseTransfer`、`createSend`、`getSendByKey`、`getSend`、`cancelSend`、`listThreadMessages`、`pendingTransfers`

### favorites（13）

`favoriteTags`、`deleteFavoriteTag`、`renameFavoriteTag`、`favorites`、`addFavorite`、`deleteFavorite`、`favorite`、`updateFavoriteTags`、`getFavoriteArticle`、`getFavoriteChannelsMedia`、`listFavoriteItemMedia`、`startFavoriteItemMediaTransfer`、`setFavoriteNote`

### groups（17）

`syncGroups`、`listGroups`、`createGroup`、`getGroup`、`updateGroup`、`clearGroupAnnouncement`、`setGroupAnnouncement`、`leaveGroup`、`refreshGroupMembers`、`getGroupMember`、`setMyGroupName`、`getGroupQrCode`、`refreshGroup`、`lookupGroup`、`removeGroupMembers`、`listGroupMembers`、`addGroupMembers`

### media（20）

`getJob`、`cancelJob`、`retryJob`、`retryJobCompletedUpload`、`getMediaJob`、`cancelMediaJob`、`retryMediaJob`、`retryMediaJobCompletedUpload`、`repairMediaWriteback`、`lookupMedia`、`getMediaAsset`、`getMediaContent`、`getMessageCardAvatar`、`getMessageImage`、`listChatHistoryItemMedia`、`startChatHistoryItemMediaTransfer`、`listMessageMedia`、`startMediaTransfer`、`uploadSource`、`releaseUpload`

### moments（12）

`listMomentNotices`、`markMomentNoticesRead`、`listMoments`、`postMoment`、`deleteMoment`、`getMoment`、`getMomentArticle`、`commentMoment`、`deleteMomentComment`、`unlikeMoment`、`likeMoment`、`getMomentMedia`

### threads（6）

`listThreads`、`getThread`、`setThreadFold`、`setThreadNotifications`、`setThreadPin`、`markThreadRead`

### 内置流程（14）

`listAccounts`、`getAccount`、`getAccountOperation`、`getAccountOperationQr`、`login`、`getCurrentCall`、`openCallControlSocket`、`openCallMediaSocket`、`connect`、`listEvents`、`streamEvents`、`getRedPacket`、`openRedPacket`、`getStatus`

### 本机维护（21）

`createAccount`、`removeAccount`、`updateAccount`、`cancelAccountOperation`、`disconnectAuth`、`logoutLocal`、`createCallSocketTicket`、`acknowledgeEvents`、`disconnect`、`forgetCredentials`、`logout`、`createMediaTicket`、`cancelOperation`、`getOperation`、`getOperationQr`、`recoverProjection`、`shutdownDaemon`、`prepareOfficialProfile`、`listTokens`、`issueToken`、`revokeToken`

## 验证与升级

更新上游时先用 `node scripts/native-contract.mjs <openapi.json> --check` 检查原文件摘要与转换结果。同步新版类型和客户端后，再运行能力审查、类型检查与测试。新接口不能仅靠名称推断权限。
消息顺序、重试、旧回执、申请变化和跨聊天路由见 `tests/agency.test.ts`。媒体和通话使用隔离 HTTP、WebSocket 服务。原生目录的全部可分发操作在 `tests/native-ops.test.ts` 验证路径与请求结构。
