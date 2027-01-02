# 3. Agent-First 的系统设计

当 Agent 在长任务中反复调用工具、修改代码和读取结果时，不能只靠对话记忆判断已经完成的工作。ForgeKit 优先提供机器可读接口，以持久化账本保存正式状态。操作者通过终端和只读界面核对依据。

## 给机器精确接口

状态、配置及多项工作流命令提供 `--json`。例如 `forge instance list --json` 展示有效实例配置，`forge ledger readiness <task-id> --json` 列出候选门槛与缺口。程序可直接检查结构化字段。

调用前核对仓库、分支及固定提交，引用回执还须核对事件序号。账本为每项任务递增分配事件序号（seq），通过事件自身及前一条摘要核验记录的完整性。数据库触发器禁止更新既有事件，纠正须经合法入口记录后续事实。

普通异常时，CLI 向 stderr 报错并非零退出。Agent 按输出与实际状态识别冲突、缺失输入或前置条件，修正并重查后决定能否重试。涉及外部操作还须查目标回执，避免重复发布。

## 把授权交给操作者

模型说明请求目标、内容和待决问题，操作者负责审批。完整规格须由操作者在主会话独立输入确认短语，派生前账本须有见证。

Rex 中，`forge ask --json` 发送普通选择或输入请求，Agent 只采信成功回答。正式审批由操作者独立输入或通过 Rex 面板人工确认，经 hook 捕获；执行时仍核对获准目标及当前状态。

Observatory 的 HTTP 服务绑定本机回环地址，呈现任务、风险、历史证据及缺口。账本及受控 CLI 维护关键状态与批准事实。详见 [Rex 原生终端协作](../03-control-plane/rex.md) 与 [Observatory 四层观测台](../03-control-plane/observatory.md)。

## 三层职责

通用流程跨项目复用，项目决定验证脚本、交付终点及仓库约定。ForgeKit 分三层，按已安装规则处理任务。

| 层次 | 职责 |
| --- | --- |
| L0 核心骨架 | 通用工作规则、skill、代理角色定义。 |
| L1 工作台实例 | 私有仓库卡、配置、项目验证阶段、工程与交付规则。 |
| L2 执行引擎 | 由 CLI 及底层模块处理账本、评审、验证、交付和 Guard 判定。 |

升级时，同步更新受管规则，按安装契约保留实例配置。通过 CLI 查询实际生效规则。参见[工作台配置](../03-control-plane/workbench-and-config.md)。

源码路标：`src/bin/cli.ts`、`src/cli/cli.ts`、`src/ledger/base/transactions.ts`、`src/ledger/base/chain-check.ts`、`src/hooks/runbook-prompt.ts`、`src/rex/ask.ts`、`src/ui/http/server.ts`、`templates/`。
