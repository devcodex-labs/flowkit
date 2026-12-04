# 参与贡献

FlowKit 采用专有许可，仅允许经过授权的协作者提交问题、文档改进和实现修复。产品使用说明见 [README.md](README.md)，本地准备与文档维护见[网站贡献指南](website/content/community/contributing.mdx)。[AGENTS.md](AGENTS.md) 记录长期架构与核心契约，本文件规定工程协作与合并流程。

## 职责与授权

- 项目所有者确认产品目标、架构、需求范围、例外及发布授权。Chat 负责需求与架构分析、合理性和必要性审查及裁定。Codex 可执行实现、测试和复证。
- 实施者负责自审，独立复证在独立会话或审查上下文中进行。Work 可参与，产品模式不构成门禁。独立会话可以提供技术复审证据。GitHub 要求独立审批时，须由符合仓库规则的审查者完成。同一实施者不得冒充独立审查者。
- GitHub Actions 提供自动化验证证据。独立复审、必要的真实业务验收及项目所有者授权各自仍须满足。范围变化、关键证据不足或安全例外须交回所有者裁定。

## 分支与提交

- `develop` 为长期开发分支，按已获批准的范围分批提交。使用 Conventional Commits，并标明所属需求或问题编号。每批开始及续接前核对 Base/Head/Tree、授权和在途改动；基线漂移先处理并复验。
- `main` 为经审查验证的主线。单人开发可在固定提交完成门禁并取得合并授权后合入 `main` 并推送。多人协作可使用 PR。实际仓库保护要求 PR、审批或其他检查时必须遵守并如实报告，禁止伪造审批、使用 admin bypass 或擅改保护。禁止强推、重写或删除长期分支。

## 审查、复验与合并门禁

1. 确认已批准问题、适用场景、源码证据、合理性、必要性、替代方案、影响范围及关闭条件。区分缺陷、架构决定和待补证项。按影响面核对公开行为涉及的实现、类型、测试、示例、Skill、Provider、文档及实际包。
2. 每批对固定 SHA 自审和独立复证，核对 Base/Head/Tree、实际 Diff、正反例及必要测试。记录实际命令与退出码、CI run/attempt 和结果、未验证项、风险及回滚方式。区分已验证、待补证及阻断项。Base 或 Head 变化时复验受影响的证据，已知新安全回归须先解决。
3. 独立复证使用低权限、锁定依赖、无生产数据和发布密钥的环境，执行前审查安装、构建、测试、CI 及权限变更。真实模型和 Host 验证须获授权，敏感证据保存在获授权的位置。禁止修改门禁、降低断言或省略必需反例来取得通过。
4. 合并前确认所有者授权、独立复审、实际权限及分支保护、必要测试和准确 Base/Head/Tree。用预期 Head SHA 和最新 Base 门禁或独占合并窗口防止漂移。推送后核对远端 `main` 的实际提交，并将 Tree 与已验证的合并 Tree 比对，差异须查明并复验。核对 `main` 的实际 CI，确认 `develop` 无新增未审提交后按需非强制快进同步，更新记录。主线回归时暂停后续批次，保留证据，通过经审查的修正或回退纠正。
5. 研发批次、自审复证、合并和发布各有适用门禁。记录剩余跨批依赖及待实测项，在相应阶段处理。发布、Tag、部署、真实业务写入和数据清理须另获所有者授权。

## 本地验证

SDK 使用 Node >=22.13.0，开发文档站使用 Node >=24。在仓库根目录按需安装锁定依赖，再按改动影响面选择验证命令。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm --prefix website ci --ignore-scripts --no-audit --no-fund
npm run verify
npm run docs:check
npm run docs:examples
npm run docs:build
```

按需补充定向、跨平台、包、浏览器、安全及真实 Host 验证。[CI 工作流](.github/workflows/ci.yml)配置在 `main` 和 `develop` 的 push 及 PR 事件触发。推送后须核对实际 run、attempt、固定 SHA 和结果。生成产物使用 `npm run build` 与 `npm run update:goldens` 更新，不手改 header。普通文档改字无需机械更新 golden。

使用 `npm run docs:dev` 编辑站点。示例主源位于 `examples/docs/`；修改后运行 `npm run docs:sync` 同步 README，再验证消费者。页面使用完整可执行文件、准确输出、错误恢复和相关链接；不要复制私有模块或提交临时日志。

## 问题报告与发布

问题报告请附 Node/npm/系统、FlowKit 版本、最小 workflow/host/Skill、配置、命令与退出码、期望和实际结果。删除密钥、用户数据和不必要业务内容。源码访问权限不授予再分发权，见[专有授权协议](LICENSE)。发布由维护者在另行授权后按[发布说明](https://devcodex-labs.github.io/flowkit/maintainers/releasing.html)执行。
