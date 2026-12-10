# 离线版画样张交接台

这套工具为两处展览工位制作合成展签。制版室将印版编码为独立行状来件，值守台确认对应版号，在纸面套准各印色，检查本次打样结果，再出具可离线复算的交接件。入口使用虚构材料和参数。

运行 `npm test` 检查编解码、叠印、校准及领取业务。运行 `npm run acceptance` 可验证同一来件从坏行诊断到独立交接复算；运行 `npm run scroll` 可走一遍长幅题字两块从先收一块、齐块拼合、校准漂移/坏行待核到交接包复算的合成流程。构建后运行 `npm run proof -- --help` 查看命令。

印版 JSON 使用 `studio`、`id`、`revision`、`ink`、`width`、`height` 和 `rows`。印色为 black、gold、blue 或 red，单点色量为 0 至 15。位置从左上角的零开始，按行读取。INKB 文件的固定头给出目录长度及摘要，目录为每行保存范围和摘要。目录及实际文件长度吻合时，可以分别诊断坏行和其他有效行。单行按相邻相同色量压缩，完整行必须恰好产生声明的宽度。

`sample` 使用的作业 JSON 包含 `name`、`station`、`width`、`height`、`trim`、`pointBudget`、`inkBudget`、`layers`。裁切包含 `x`、`y`、`width`、`height`。一个版层先绕自身坐标旋转，再置于纸面给定位置，用 `plate` 中的制版室、印版号和版本以及 SHA-256 `digest` 匹配收到的文件。每个印色可以有多层。纸面实际色量累加，报告样张外的实色、裁切外的用量和额度冲突。

`region` 的窗口输入包含 `x`、`y`、`w`、`h`，会单列缺少材料的行。该报告可帮助定位，但带坏行的来源不能据此发布为完整样张。`inventory` 的清单条目包括 `ref`、`ink`、`width`、`height` 和 `digest`。收到同一来源的相同文件可重传，内容不同的相同版号需要查清。

套准请求 `calibrate` 包括 `workbench`、纸面尺寸 `paper`、允许最大偏差 `tolerance` 与 `marks`。标记注明 `id`、源坐标 `plate` 和纸面实测坐标 `print`。候选偏差越限或并列时拒绝出具校准件。同一份源和测量可由 `verify-alignment` 独立回读。提供的算法使用四个正交旋转，不自动应用到另一张纸的作业。

领取件附本次作业及各层冻结原件，核验端重新进行套准和累加。SHA-256 用于一致性核对，原件和批准信息通过已知工位交换。文件均以二进制读写，整数采用大端序。完整示例见 `examples/sample.ts`。

## 长幅题字的分块来件（INKC）

长幅题字只能切成数块、由两处制版台分别寄来时，使用 `INKC` 分块格式（`src/plate/chunk.ts`）。它与 INKB 共用同一套行压缩编码、逐行长度与 SHA-256 目录：目录头额外登记制版台 `studio`（来源）、长幅编号 `id`、`revision`、印色、分块宽高、整纸 `sheetWidth/sheetHeight`、分割计划声明的纸面位置 `x/y`、块序号 `index` 与总数 `count`、可读台名 `label`，以及可选的接边校准记录（场地、纸幅、容差、四向旋转、偏移和标记）。校准记录在编码和回读时都会用 `register` 重新拟合，不能由标记重现的套准只作待核，不参与可信映射。

分块与当前整版双向互读：`split-scroll <整版 JSON 或 INKB> <分割计划 JSON> <输出目录>` 按矩形裁切整版并为每块写出 INKC（计划可逐块指定寄发制版台与校准）；`encode-chunk` 直接编码分块 JSON；`inspect-chunk` 逐行诊断坏行。拼合达到 `ready` 后，`assemble --out <merged.inkb> <分块...>` 导出的是标准 INKB，可直接交给既有 `sample`、`compare`、`release`、`verify`。

`assemble <分块...>`（别名 `assemble-chunks`、`join-chunks`、`merge-chunks`、`merge`）输出拼合报告：

- 每块保留声明位置 `declared` 与按校准落到整纸的实际占据 `effective`、映射方向/偏移、坏行和贡献像素数；画布以 `255` 为未证哨兵，报告 `canvas.rows` 中未证单元格为 `null`，色量 0–15 原样保留，绝不平均或补零。
- 只到一块时状态为 `partial`：`visible.extent` 与 `canvas` 给出已看见范围，`unclaimed.rows/boxes` 和 `missingIndices` 给出还不能领取的范围，`canClaim` 为 false。
- 重合对逐格统计两侧色量；`identicalValueMatches` 只是数值相同计数——相同数值既可能是同一物理位置，也可能只是下一个字。重合只有同时通过 `sourceGate`（同长幅编号/版次/印色/纸幅/块总数、序号互异且无同号异文、文件摘要可核）与 `positionGate`（重合框内每格都有两侧有效行，坏行/越界形成的缺格计 `unknownCells`），且接边两侧校准相对位移不超过容差、色量相容时，才以 `dedupe:"merged"` 按同一次资料去重。
- 校准不一致（含校准不可复现、相对位移超差）、来源无据、位置缺证或色量冲突时，重合 `dedupe:"held"`，整份报告状态为 `review` 并列入 `pending`。接边校准漂移时即便重合色量全部吻合也待核；坏行中的空白不会因对侧同色而被记成已证，坏行独占区域在画布中保持 `null`。
- `segments` 是交接复核台账：`exclusive` 为真实独占段、`duplicate` 为已去重重复块、`held` 为待核重合，每条登记 `providers`（制版台、块序号、文件摘要）与统计；`providers` 汇总各台贡献、独占格与重复格。

`scroll-review <原整版 INKB> <分块...>`（别名 `review-scroll`、`chunk-review`）在拼合报告上与当前整版逐格对照，给出 `sameRaster`、差异明细（前 64 处）、未证格和各色量总额变化；`scroll-pack <输出 SCRL> <原整版 INKB> <分块...>` 冻结原整版与全部分块，`verify-scroll <SCRL>` 重新拼合、过闸并对照，独立复算交接结论。分块流程只处理 `examples/scroll.ts` 一类虚构合成样本，不连接任何真实设备。

