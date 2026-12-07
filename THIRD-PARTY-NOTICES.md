# 第三方与历史来源

- Host 工具、Grok Images 请求、文件结果协议和客户端预览源于旧桌面封装的 `plugins/image-gen`，迁移基线为 `5db258dbab52db30ebd7740c251d519fda1951fd`。
- OpenAI 后端与 DSH 的 `imagegen` 技能参考了 [OpenAI Codex 的 imagegen 系统技能](https://github.com/openai/skills/tree/main/skills/.system/imagegen)的 GPT Image API 说明和提示词方法。OpenAI 客户端和技能说明为适配 DSH 编写。
- 浏览器构建资源包含 Zod 4.4.3，按 [MIT 许可证](LICENSE.zod) 分发。
