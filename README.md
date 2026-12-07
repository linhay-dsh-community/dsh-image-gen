# DSH 生图插件

`@linhey/dsh-image-gen` 在 DSH 会话提供 `image_gen` 和 `image_edit`。两种后端都把结果写入当前工作区的 `images/<编号>.<格式>`，对话卡片支持预览并打开结果。

| 后端 | 工具参数 | 凭据与配置 |
| --- | --- | --- |
| OpenAI GPT Image | `provider: openai` | DSH 凭据服务或宿主环境的 `OPENAI_API_KEY`。默认 `gpt-image-2`，可用 `DSH_OPENAI_IMAGE_MODEL` 指定其它 GPT Image 模型。请求发往 `api.openai.com`，按 API 账号计费。 |
| Sub2API Grok Imagine | `provider: grok` | 复用当前会话供应商路由的 `baseURL` 和凭据引用。自定义连接时同时设置 `DSH_IMAGE_GEN_BASE_URL` 和 `DSH_IMAGE_GEN_API_KEY`。可以单独设置 `DSH_IMAGE_GEN_MODEL` 和 `DSH_IMAGE_GEN_EDIT_MODEL`。编辑默认使用 `grok-imagine-image`。上游须返回内嵌的 `b64_json` 图片。 |

未指定 `provider` 时沿用 Grok。可在宿主启动环境用 `DSH_IMAGE_GEN_PROVIDER=openai` 改默认值。两个后端都支持文生图、单图编辑和多参考图。OpenAI 可选 `quality`，编辑请求采用 multipart。每次输出一张图。引用图单张上限 20 MiB，合计上限 40 MiB。结果写入需要本地工作区以及报告完整文件写入限制的宿主沙箱。

DSH 的 `imagegen` 技能包含提示词、参考图和交付方法。OpenAI 后端使用 Codex 技能所描述的 Images API，凭据采用 API Key。Codex 应用继续管理其内置工具和订阅凭据。

## 维护

宿主入口为 `index.js`，后端协议集中在 `providers.js`。客户端源码位于 `src/client.js`。

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run build:client
npm test
```

从 DSH 桌面会话运行以下验收。它使用本地假供应商、真实宿主沙箱和预览接口。

```sh
env -u DSH_IMAGE_GEN_BASE_URL -u DSH_IMAGE_GEN_API_KEY -u DSH_IMAGE_GEN_PROVIDER \
  ELECTRON_RUN_AS_NODE=1 NODE_DISABLE_COMPILE_CACHE=1 \
  "$DSH_NODE_EXECUTABLE" --test test/native-acceptance.mjs
```

用 DSH 的「插件 → 添加插件 → 本地目录」链接本目录。客户端改动重建后，在插件管理器中重新应用此插件条目。

离线用例覆盖两种后端的请求格式、工作区写入和预览协议。上面的宿主验收使用本机假供应商，不消耗付费出图额度。

迁移来源见 [第三方与历史来源](THIRD-PARTY-NOTICES.md)。
