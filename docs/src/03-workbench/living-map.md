# 按需活地图（Scanner 与卡片探针）

接手一个陌生模块时，目录树可以告诉人文件放在哪里。入口从哪里调用、哪个表保存状态、
哪些改动要走完整验证，还需要从现行约定和代码核实。一次性把这些判断写全，会积攒大量
无人复查的描述。每次都重读一遍 repo，又会反复花时间寻找同一组入口。

工作台把可重算的本地观察与已核实的工程知识放在两个地方。扫描按需生成 repo 骨架、项目声明
和历史信号。repo card 保留工程契约，领域卡记下少量长期关注区域及其 Git 基线。
再次接手时，先对照基线与当前提交快照，再看是否要回到实现复核原有判断。

## 一次测绘怎样成为一张卡

```mermaid
flowchart TD
    Layout["工作台布局与登记 repo"] --> Scan["离线 repo 扫描"]
    Tree["工作树与项目声明"] --> Scan
    History["本地 Git 历史"] --> Scan
    Scan --> Findings["入口、样本和候选路径"]
    Findings --> Read["Scanner 与代码查证"]
    Read --> Draft["repo card、领域和配置草案"]
    Draft --> Approval["操作者确认"]
    Approval --> Maps["保存 repo card 与领域卡"]
    Approval --> Config["写入获准的实例配置"]
```

`forge apply` 是 CLI 的只读入口，`apply` Skill 则规定怎样核实、征求意见和落盘。
Scanner 是只读角色，负责找调用方、配置和符号，返回精确路径、行号和观察到的事实。
它可以把一次目录扫描缩成可核对的阅读清单。归纳业务职责、核对历史兼容性以及维护索引，
由主 thread 结合证据和既有授权完成。

几个边界贯穿这条路径。

- **repo 决定归属。** 同址单 repo 用 repo 名 `.`、领域目录 `root`。在上层组织多个项目时，领域卡属于实际 repo。
- **锚点决定探针范围。** 卡里只存能够定位到实现的 repo 内相对路径，基线记录实际核对过的完整 Git 对象号。
- **观察支持判断。** 提交同时修改两个目录，只能证明它们一起出现过。领域归属、历史兼容要求和策略取值须结合代码与约定确认。

## 离线扫描怎样获得事实

在工作台根运行以下命令。首条扫描工作台，第二条聚焦一个并列 repo 中的目录。在同址单 repo 中可用 `--repo .`。

```sh
cd /path/to/workspace
export PATH="$PWD/.workbench/bin:$PATH"
forge apply --json
forge apply --repo service --focus src/orders --days 180 --json
```

扫描器验证本地 Git checkout 和 repo 边界，发现直属项目。若根目录组织独立子 repo 或子模块，
会将它当作容器。只有无子项目边界的合格根 checkout 才作为单 repo 项目 `.`。
对子模块、嵌套 Git 边界和符号链接做路径检查，避免把相邻项目或 repo 外文件并进事实范围。
有明确的 `--repo` 时用该选择，否则优先用可用的登记 repo，再回退到可发现的 repo。
发现项目不会将它加入实例登记。

扫描读取工作树中可识别的声明文件和目录。工作树可能包含尚未提交的声明修改。
Git 侧则选定本地 HEAD，读取本地可见历史。两者在输出里各自有来源和限制。

| 输出 | 可用来查什么 | 读法 |
| --- | --- | --- |
| `tree`、`workspaces` | 目录骨架、工作区成员和包边界 | 局部树与全 repo 骨架服务于不同阅读范围，检查截断和成员缺失 |
| `stack`、`entrypoints` | 构建工具证据、声明命令和约定默认入口 | 对照 `source`、`cwd` 和 `declared`。包管理器冲突可能令运行器无法确定 |
| `convention_files`、`entry_signals`、`persistence_signals` | 适用规则、外部入口、模型或迁移候选 | 打开文件，沿入口、持久化与下游继续查证 |
| `git_flow`、`workflows`、`deployment_signals` | 本地分支、标签、Hook、CI 和部署线索 | 托管平台上的分支保护和部署状态需要相应目标侧证据 |
| `dir_hotspots`、`cochanges`、`cochange_neighbors`、`style_samples` | 共同演进的区域和近期参考样本 | 关注域仍按业务职责命名，共改关系提供复查起点 |
| `verification_actions`、`forbidden_paths` | 可供核对的验证动作和敏感路径草案 | 在项目声明与实例策略中核对，再交给操作者确认 |

扫描不会运行它读到的构建、发布或测试命令。Git 调用以离线方式读取本地对象。
全 repo 扫描用目录骨架呈现项目，`--focus` 缩小目录阅读面，并从命中焦点的提交寻找外部共改邻居。
默认时间窗为 90 天。静默 repo 若只在更早有提交，可加大 `--days`，本地缺失的提交仍不在可见范围内。

历史统计按窗口读取可见的非合并提交，以文件路径计算改动和共改。同一提交中重复出现的路径先合并。
聚合会限制提交数、路径和候选组合，细节可能截断。浅克隆、读取失败和空历史有独立的提示，
未能确认窗口总数时读作未知。切勿把空样本当成没有规则或没有风险的依据。

## 两类卡保存经过核实的知识

### 薄 repo card 从公开入口回到项目约定

根 repo card 写在 `.workbench/root-repo.md`，并列 repo card 写在 `.workbench/repos/<repo>.md`。
一张薄 repo card 通常不超过 120 行。选三个到五个适用的近期业务文件，再读最近大约十五到二十条提交，
对照 repo 内正式说明和真实入口。静默或新建 repo 只能找到更少样本时，写下实际依据。

薄 repo card 保留分层与命名、数据访问与事务、生成和新 checkout 准备、错误转换与日志、
最小快检和交付全量命令，以及有历史证据的旧范式边界。分支、CI 和禁区另附适用证据。
每项用真实样板路径作路标。仅看到文件较旧时，可以把历史兼容性记为待核实。

`## Domain Index` 放域 slug、一句话职责、关键锚点和领域卡的相对链接。
读者先从薄 repo card 进入，再按任务选一两个关注域。逐项罗列所有子目录会提高复查成本，
适合先建卡的是经常接手、职责复杂或需要保留长期上下文的区域。

### 领域卡记录针对某次快照核实过的职责

领域卡写在 `.workbench/domains/<repo-slug>/<domain>.md`，每张也控制在 120 行内。
正文写核心实体与状态机、外部入口、持久化及下游、历史债务或补丁区。
以并列服务 repo 的订单域为例，frontmatter 的形状如下。保存时在 `last_verified_sha` 中填写已核实的完整 Git OID。

```yaml
---
repo: service
domain: orders
anchored_paths:
  - src/orders
  - tests/orders
last_verified_sha: "<full-commit-oid>"
status: active
---
```

`repo` 使用地图的规范 repo 名，`domain` 是与文件名一致的小写 slug，锚定路径列表不能为空。
锚点宜有足够范围覆盖承诺中提到的入口与数据边界，也要足够具体，让探针能筛出需阅读的差异。
`status` 省略时视为 `active`，标为 `archived` 的卡仍可保留历史正文，但退出活动探针范围。

首次整理向操作者展示薄 repo card 摘要、候选关注域和配置草案。用入口信号与持久化信号拟定职责，
再用热点与同改邻居检查边界。按需选择先维护的一到三张卡，未能确认的锚点留待复核。
一次性任务可以直接用扫描结果。需要长期维护的范围经确认后，才保存卡与索引。

## 变更探针比较哪两个版本

```sh
forge apply check --repo service --domain orders --json
forge apply check --repo service --path src/orders/handler.ts --json
forge apply status --repo service --json
```

`check` 按域名或按路径选择活动卡，两种过滤方式互斥。路径相交包含相等和目录的祖孙关系。
`status` 汇总所选范围内的活动卡状态，省略按域或按路径过滤。它与 `check` 使用同一判据，
变化详情由 `check` 提供。

探针先确认基线是本地可解析的提交，与 HEAD 使用相同对象格式，而且是 HEAD 的祖先。
随后用工作树检查是否还有锚点可找到。在提交侧，比较两个端点快照在锚点范围内的 Git 差异，
另用 `rev-list` 统计基线之后涉及这些路径的提交数。该处的快照指纹是完整提交对象号，
判断变化用锚点差异，因此 HEAD 前进本身不足以判定某张卡变化。

按路径查询时，先判断有没有卡覆盖输入路径，再逐张检查命中的卡。
因此 `UNMAPPED` 出现在 `unmapped` 列表中，其余三态才是 `cards` 中的卡片状态。
下图假定 Git 和文件系统读取都能正常完成。

```mermaid
flowchart TD
    Path["输入 repo 内路径"] --> Match["与活动卡的锚点相交吗"]
    Match -->|否| Missing["UNMAPPED"]
    Match -->|是| Base["逐卡核对基线和祖先关系"]
    Base -->|不可比较| Broken["BROKEN"]
    Base -->|可比较| Anchor["工作树中仍有锚点吗"]
    Anchor -->|否| Broken
    Anchor -->|是| Diff["比较锚点范围内的提交快照"]
    Diff -->|有差异| Changed["CHANGED"]
    Diff -->|无差异| Same["UNCHANGED"]
```

| 状态 | 判据 | 接手时怎样处理 |
| --- | --- | --- |
| `UNCHANGED` | 锚点可用，基线可比较，提交端点在锚点内无差异 | 可沿用卡片描述。涉及未提交改动时单独查看工作树 |
| `CHANGED` | 锚点可用且有提交快照差异 | 核对变更文件、提交主题与 diff，判断是否影响现有描述 |
| `BROKEN` | 无提交、基线不可用或祖先关系无法证明，或全部锚点已从工作树消失 | 重新核实版本与锚点，确认新职责或归属后重建，退出关注时归档或删除并维护索引 |
| `UNMAPPED` | 指定的 repo 内路径与任何活动卡的锚点均不相交 | 用 `forge apply --repo <repo> --focus <path>` 接手局部，再判断是否需要建卡 |

例如基线 A 之后修改了订单目录，提交 C 又还原这些变动。锚点仍在时，A 与 C 可得到
`UNCHANGED`，同时涉及提交数大于零。反过来，未提交修改不会形成快照差异，
但在工作树中删掉所有锚点可以使卡变成 `BROKEN`。这两个判断分别回答端点差异与位置是否仍可用。

`CHANGED` 的 `check` 输出包含有上限的提交主题和文件状态，以及增删行、二进制文件数和截断标记。
格式、测试或内部实现的调整可能无需改动卡片正文，核实以后可以推进基线。局部字段、入口或约束变化
可更新对应段落。核心实体、状态机或职责边界迁移时，需要根据当前实现重建卡片。
推进 `last_verified_sha` 表示已在该提交重新核实，探针本身不推进它。

## 分辨探针异常与文档漂移

格式错误的卡片、非法锚点和底层读取失败会进入 `errors`，其他诊断按级别进入 `warnings` 或 `errors`。
Git 读取错误时卡片可能显示不可用，JSON 的状态和计数可以为空。
探针有 `errors` 时退出码为 1。得到 `CHANGED` 或 `BROKEN` 是成功得出了状态，
这些状态主要供后续阅读和维护使用。

重写分支或使用浅 checkout 时，可能找不到卡片保存的基线，或无法证明祖先关系。
应从当前 repo 与 checkout 确认能获得哪一段历史，再重核锚点。若只有部分路径消失，探针仍可能给出
普通快照状态。复核语义时把路径移动、声明变更和工作树状态一起查清楚。

保存后用 `forge doctor` 校验卡片 frontmatter、路径和索引。Skill 建议每张控制在 120 行内，Doctor 对超过 150 行的卡片给出警告，
并检查 repo card `Domain Index` 中指向领域卡的链接。再用 `forge apply status --json` 查看活动卡，
必要时让 `check` 沿任务涉及的路径复核。卡片正文由维护者对照项目入口和近期样本复核。

## 从扫描建议到验证和敏感路径策略

`$apply` Skill 将扫描得到的入口与各 repo 的清单、锁文件、CI、构建脚本和 repo card 对照，
找出新 checkout 运行第一项检查前需要的命令。Bun、pnpm、npm、Yarn 项目核对锁定安装方式，
Go、Python 和 Rust 项目核对模块下载、环境同步或依赖获取步骤。纯脚本项目可以留空。

草案为每条准备命令设置 `extensions.actions.<id>.purpose: prepare`，写明实际 `argv`、`cwd`，
把锁文件等固定输入列入 `inputs`。准备列表直接写动作 ID，验证列表写 `extensions.stages` 绑定的阶段 ID。
向操作者并排列出各 repo 最终的 `prepare` 与 `stages` 顺序，确认后再应用。

共享顺序写入 `extensions.verification.prepare` 和 `extensions.verification.stages`。
`repos.<repo>.prepare` 可整组替换或用 `[]` 清空，已登记的根 repo 用 `"."`。
`doctor` 提示延迟检查的项目文件，Doctor 还检查现有登记 checkout 中默认与命名计划的声明 inputs，缺失或不可读会报告。候选 SHA 的正式预检参见[实例配置](instance-configuration.md)。
核对每个仓的阶段依赖与实际变更路径；用 when_globs、exclude_globs 划定影响范围，inputs 绑定固定输入，
明确 profiles 与 required_profiles 的默认及额外验收门槛。验证 forbidden_paths 在实际 checkout 检查，和快轨禁区分别声明。

扫描也会从迁移、部署和安全配置等线索提出 `forbidden_paths` 建议。
操作者核对候选路径及影响后，获准项才写回 `.workbench/ship-policy.yaml`。
同一份草案还可提议评审、运行时只读查询、失败解析、Skill 补充和按 repo 技术选型。
用户暂缓时保留预览。生效设置可以用 `forge instance list --json` 核对，
实际验证的版本、隔离条件和证据由[验证入口](../02-engine/verify-and-fixtures.md)处理。

## 代码路标

- **发现与扫描。** `src/apply/cli.ts` 注册扫描和两个探针命令，`catalog.ts` 定位 repo 和路径边界，
  `scan.ts` 合并目录观察与历史信号。`inventory.ts`、`facts.ts`、`workspaces.ts`、`signals.ts` 提取本地事实。
- **历史与状态。** `src/apply/history.ts` 聚合近期提交，`history-samples.ts` 选择样本，
  `probe.ts` 判定状态，`probe-diff.ts` 摘要 Git 差异。`cards.ts` 与 `cards-index.ts` 校验保存的地图。
- **维护流程。** `core/.agents/skills/apply/SKILL.md` 说明材料复核和确认流程。
  `core/.codex/agents/scanner.toml` 限定只读检索职责。扫描与探针的公共行为见 `tests/apply/repository-scan.test.ts`。
