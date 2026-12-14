---
name: verify
description: 按目标仓声明的阶段验证待交付版本，记录执行环境、实际证据及夹具清理结果。
---

# 验证待交付版本

**输入**为任务、目标仓和 SHA、验收标准、冻结用例及有效实例配置。

全套测试、构建或隔离检出等耗时的完整 `forge verify` 交给 executor，首次派发显式使用 `fork_turns="none"`。由它运行至结束，一次返回正式回执和关键结果，主会话避免反复轮询日志。

1. 用 `forge instance list --json` 查阶段和环境，用 `forge doctor . --json` 定位配置问题。已有全局显式阶段可由各仓继承。依赖旧隐式阶段或新登记的仓，用 `$apply` 整理项目命令，或在 `.workbench/workbench.yaml` 定义验证动作和阶段，再设置 `extensions.verification.repos.<repo>.stages` 或 `extensions.verification.stages`。补齐配置后重跑。
2. 默认 `worktree` 在干净的任务检出中执行，沿用本机 HOME、工具链和现成依赖。开发依赖由操作者准备，冷启动构建由 CI 管理。全局或仓级可配置 `environment: isolated`，也可在本次命令加 `--isolated`，以固定 SHA 重建临时检出并使用独立 HOME。
3. 用 `forge instance show stage <id> --json` 核对动作与来源。开发和修复期间只跑受影响的定向测试。交付前在最终候选 SHA 直接执行一次 `forge verify --task "$TASK" --repo "$REPO"`，由它运行全部配置阶段并生成正式回执，避免先手动跑同一 SHA 的全量套件。换到新候选 SHA 时会自动中止同任务同仓仍在运行的旧验证。同 SHA 并发默认拒绝，需要替换时加 `--replace`。必要时传 `--cwd "$CHECKOUT"` 选择检出。核对有序阶段和退出状态。同一候选与条件的成功回执可复用，复用时返回 `reused` 和原序号。历史回执保留，环境、阶段或策略摘要变化时重验。开发中可用 `forge instance run <id>` 调试单个阶段，或用 `forge verify --task "$TASK" --kind <kind> -- <command>` 检查定向结果；交付采用完整回执。
4. 阶段的 `cwd: "."` 指向目标检出根；目标仓名或仓内目录映射到该检出内。实例私有适配器可用 `cwd: .workbench/actions`，通过 `FORGE_VERIFY_CHECKOUT`、`FORGE_VERIFY_SHA` 与 `FORGE_VERIFY_ENVIRONMENT` 获取目标。从公开入口核对结果，例如断言 CLI 的退出码、输出及账本记录。
5. 复核结果与脱敏日志，清理本次创建的服务和夹具。Forge 清理自己的临时检出和夹具副本。若项目改动任务工作树，处理变更后重跑。

交付前的 readiness 和 baseline waiver 用于主干合并与最终交付。尚缺证据时，继续执行验证，并在实例授权范围内部署到中间环境、运行集成验收，按实际结果登记通过或失败。

环境验收可用 `extensions.verification.required_evidence` 配置，仓级 `repos.<repo>.required_evidence` 整体覆盖全局列表。用 `forge ledger readiness "$TASK" --repo "$REPO"` 核对当前 HEAD，按输出命令登记实际结果。人工豁免用 `forge ledger waiver create --task "$TASK" --repo "$REPO" --evidence <kind> --sha "$HEAD" --reason <理由>` 登记，操作者在主会话单独发送 `批准 <bw-id>`。

**输出与完成条件**为绑定版本的静态、执行及集成结果、退出状态和夹具清理结果。缺权限、缺外部服务、执行失败和仅编译分别注明。必需验收有通过回执或有效人工豁免后交给 ship。

隔离模式按 Bun 锁安装依赖，可用 `BUN_INSTALL_CACHE_DIR` 指定缓存目录。离线安装使用 `forge verify --isolated --offline` 并提供已预热的缓存。只有 npm、pnpm 或 Yarn 锁文件的项目可配置 `worktree` 并预先安装依赖。私有验证适配器的可执行程序和可识别的解释器入口脚本参与策略摘要。将配置、模块及其他固定输入列入动作的 `inputs`。通过参数传入由程序写入的输出路径。

项目动作的相对程序和 `inputs` 按选定提交校验。doctor 在实例层检查路径格式，forge verify 在指定 SHA 检查实际文件及程序的可执行位。私有适配器的文件在实例目录检查。

若目标提交包含 Git 子模块，先在所选本机工作树准备各层子模块。验证器从这些本地仓库按 gitlink 固定的提交重建隔离检出；缺少工作树或对象时报告准备失败。

两种环境均可用 `--fixture-env NAME=/absolute/file` 提供普通文件，可以重复指定不同名称。名称以 `FORGE_FIXTURE_` 开头，或带有 `_TEST_FILE`、`_TEST_ARCHIVE`、`_FIXTURE_FILE`、`_FIXTURE_ARCHIVE` 后缀。验证程序从环境变量读取仓外私有临时目录中的只读副本。账本记录名称与 SHA-256；涉及版本的夹具由测试核对预期摘要。

任务校验脚本、归档夹具、日志和报告副本统一放在 `.workbench/runs/<task-id>/`。运行 `forge ledger prune --runs-only` 预览超过实例保留期的终态任务目录，携带 `--apply` 清除这些运行产物。规格和正式回执保留。
