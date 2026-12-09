# 展签来源复核台

离线检查采用合成资料的展位、样品、准用范围与展签。在展会上可用于归档演示。样例不表示真实产品、许可或认证。

```sh
npm ci
npm run build
npm test
npm run acceptance
npm start -- encode --scope samples/scope.json --entries samples/entries.json --output /tmp/exhibit.seq
npm start -- review --scope samples/scope.json --file /tmp/exhibit.seq --request samples/request.json
```

源文件采用 UTF-8 JSON 文本序列。每条以 ASCII RS（0x1e）开头，紧接 JSON 对象，外部以 LF 结束。允许对象内部换行。原文范围是从零起算的半开区间。外层对象严格解析，重复键、无效文字、序列中断保留源位置，单条最大 64 KiB。

批次由 open、样品或撤样记录、seal 或 abandon 组成。封口计数须与实际记录一致；未封口的材料不能加入台账。新批次日期按已确认收件顺序递增或相等，来源版次递增。重传的内容需与已接收批次相同。样品记录注明来源、展位、产区、批号、重量及约定的多语称谓。只有合法来件才能生成展卡，撤样不擦除历史依据。

可用 `compare --widths 1,83,4096` 复算不同读取边界。`inspect --salvage yes` 排查坏尾，不能用于正式签样。`seal` 将完整展签保存到新路径，`verify` 可核对原输入和原许可。查样品用 `lot`，按源字节反查用 `locate`。收件清单通过 `receiving` 核对，均匹配时使用 `close-receiving` 留档。盘点用 `reconcile`，按日期对照及现场查询可使用 `changes`、`tour` 等，运行 `npm start -- --help` 查看命令。

## 掉线续印与成套交付

展签按展位装成套，整套打印只生成同一份清单，掉线后按同一清单续办，不重打整份。

- `print-manifest` 把当次核准展签（`seal` 封条）、原始声明摘要和许可摘要封成打印清单，每张纸有顺序纸张号（`P0001`…），每个展位对应一个套件（`S001`…）。`manifest-verify` 可复算清单与原件、许可、展签版次完全一致。
- `job-open`/`job-assign` 建立打印任务并指派印点。每张纸有三种状态：`printed`（回执证实已打印）、`blank`（回执证实未输出）、`unknown`（是否实际完成不清楚，须人工清点）。初始全部为 `unknown`。
- 设备恢复连接后用 `job-receipts` 补报，回执以 RS 分帧、可分段到达、可按一字节一块读入；同一回执重发只计重复、不推进状态，凭据变化或状态冲突一律拒绝。一批回执先整体校验再落账，任一条非法则整批不生效。
- 纸张状态只接受 `unknown→printed/blank` 与跨轮次的 `blank→printed`（证实未输出的补打）。`printed` 是吸收态，不会再接受另一张可交付打印件，从源头避免重复交付。
- 印点换走用 `job-replace` 开新轮次；旧印点那一轮迟到的回执走 `job-late`，只确认对应纸张、不复活旧轮次。
- `job-resume` 只为 `blank` 纸张生成续打件；`unknown` 纸张在 `job-status` 的 `held` 中列出待清点，系统不会向任何机器发出可能重复的打印件。与待清点套件无关、已证实齐备的套件可用 `job-deliver` 照常成套交付，存在未决纸张的套件被拒绝封口。
- 任务状态每次写入新路径且带封条，重开时复算；`job-audit --paper P0001` 按纸张号给出全部回执凭据、所在轮次、当时展签版次及交付封条，供班后核对。

