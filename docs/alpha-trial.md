# 本地 Alpha 体验指引

本地 Alpha 已完成限定范围验收：AL-01～AL-10、AP-01～AP-04 全部通过，
包括真实 60 Hz 环境的滚动测试。详情见 [验收报告](alpha-verification.md)。
这不等于原始 M1～M5 的全部要求均已完成。

以上是 `10e00a5` 的已验收 Alpha 基线。当前工作树新增了大文件只读路径，
该目标的正式桌面/性能回归尚未完成；当前边界见 [大文件体验指引](large-file-read-trial.md)。

## 启动

需要 Go 1.24 或更高版本。普通运行不需要 Node；浏览器自动验收才需要 npm/Playwright。

```sh
cd /Users/hoo/AIStudio/opencsv
make serve
```

然后打开 [本地应用](http://127.0.0.1:43255/)。此命令和地址已实测；交付时服务已关闭，
需要先运行上面的命令。请始终使用相同地址，不要在 `localhost` 和 `127.0.0.1` 间切换，
否则历史记录和恢复草稿会属于不同的浏览器存储空间。

端口被占用时，不要关闭不认识的进程，可以改用：

```sh
GOCACHE="$PWD/.cache/go-build" go run ./cmd/opencsv serve -addr 127.0.0.1:43256 -web web
```

对应地址是 [备用本地入口](http://127.0.0.1:43256/)，后续重启也要使用同一端口。
不要把服务绑定到公网或局域网地址。停止时在启动它的终端按 `Ctrl+C`。

## 十分钟体验

已准备好的生成样本：`/Users/hoo/AIStudio/opencsv/.cache/alpha/trial.csv`。
需要重新生成时，在项目目录运行以下命令；它会覆盖这个试用样本：

```sh
GOCACHE="$PWD/.cache/go-build" go run ./cmd/opencsv generate -rows 1000 -cols 8 .cache/alpha/trial.csv
```

1. 在顶部路径框输入样本绝对路径并回车。应看到 1,000 行，第二列从 `segment_0` 开始。
   建议先用宽度至少 1024 像素的桌面窗口。Settings 中可切换简体中文。
2. 选一个单元格，在右侧 Cell 区修改内容并点 Apply。试一次中文多行输入，
   再用 `Cmd+Z` 撤销。聚焦表格后试复制、粘贴；Cmd 按钮可打开命令面板。
3. 用 Find 查找 `segment_0`，试大小写/全单元格选项。替换前先点 Preview；
   选择范围后启用 Sel，可限制替换范围。确认撤销能恢复结果。
4. 在列上使用 Filter 或 Builder，再组合排序。清除视图后应仍看到全部原始行。
   可切到 SQL 运行 `SELECT * FROM current LIMIT 10`，检查当前未保存修改是否可见。
5. 点击 Save As，另存到一个新的测试路径，再重新打开。直接路径打开支持原地 Save，
   保存前会生成备份。清空路径后用 Open 选择文件属于临时上传，必须明确另存位置。
6. 在测试文件中做未保存修改，点击文件标签的关闭按钮，检查警告后选择取消。
   外部修改冲突、只读和草稿恢复已自动验收，不需要用重要原件做破坏性实验。

体验大文件阅读时，可以打开已生成的 `.cache/alpha/100mb.csv` 或
`.cache/alpha/million.csv`，只浏览和滚动。不要把它们用于本轮大文件编辑/SQL 验收。

## 数据边界

- 首轮只用副本或生成文件；已验收编辑、结构操作、SQL、Profile、Compare 的范围是
  10 MB 以内 CSV/TSV，不是任意文件或 1 GB 编辑保证。
- 恢复草稿最多保留五份，每份是至多 10 MB 的 UTF-8 CSV 快照。恢复后需 Save As，
  不会自动覆盖原文件，也不承诺保留原编码等格式元数据。
- 草稿在修改确认后延迟保存，不等同于即时落盘。关闭浏览器前主动 Save；
  清理浏览器数据、换端口/用户配置或使用隐身模式，会影响草稿可用性。
- 当前大文件路径会禁用编辑及整文件处理，不能据此宣称已支持大文件编辑。桌面壳、安装包、
  跨平台、完整 M6 与 M7 均不属于本次交付，没有引入 MyGo。
- 普通回归现在默认无界面且不使用系统剪贴板；完整桌面验收需要另行协调，
  运行时不要同时操作测试窗口或复制私人内容。

## 复测与反馈

AP-04 已在固定 60 Hz 下通过三次 10 秒测试：P95 帧间隔分别为
17.6、17.6、17.7 ms，没有超过 100 ms 的主线程长任务。需要复测时，
须先按 [测试约束](browser-testing.md) 协调桌面时间、验证专用工作屏和固定 60 Hz。
下面是验证完成后的复测命令，屏幕名称本身不会移动浏览器窗口：

```sh
OPENCSV_TEST_MODE=desktop OPENCSV_TEST_DISPLAY='<已验证的工作屏名称>' OPENCSV_TEST_DISPLAY_BOUNDS='<实测的[x,y,width,height] JSON>' ALPHA_RUN=60hz npx playwright test --project=performance --grep AP-04
```

三个 10 秒测试均须通过，不能修改阈值来消除失败。全部验收结果、环境和性能
追踪文件位置都在 [验收报告](alpha-verification.md)。Alpha 基线的验收没有自动扩展到
其他 milestone；当前大文件目标由用户另行批准启动。

反馈时请附：操作步骤、期望与实际结果、浏览器版本、文件格式/大小，以及不含敏感数据的
最小样本。优先反馈错误结果、保存/恢复问题和阻断日常工作的交互。
