# 站点 IPsec 换钥中的双端承接

IPsec 演练用协商摘要和安全关联序号模拟数据面，不进行外网连通或加密报文构造。
所有“发送”与“接收”都是对资料对象的内存重放，不接触真实隧道、密钥或报文。

使用 Node.js 22.23.4。`npm test` 检查资料并运行全部演练断言；`npm run data`
查看数据源及记录数，`npm run data -- traffic` 只输出这个来源的记录。

## 输入资料

每个来源使用 UTF-8 NDJSON，每行一个对象。id 为源内的记录或业务标识；多来源记录
按各自时间字段解释。

- `data/traffic.ndjson`。可用字段为 `id kind source destination peer`。id 表示一种业务流；
  peer 是业务准许的远端；source/destination 是本站与对端的网段。也可写
  `selectors: [{ local, remote }]` 给出多组更细的选择器。
- `data/associations.ndjson`。可用字段为 `id path direction epoch traffic until replayWidth`。
  direction 是从站点看 tx 或 rx。traffic 是关联准许的业务流，replayWidth 表示序号窗口
  宽度，until 是有效期截止。可选的 `selectors` 只能落在所声明业务流的网段内。
- `data/peerViews.ndjson`。可用字段为 `id at association side gate kind`。side 为 local 或
  remote，gate 为 receive、send、withdrawn 或 lost。每条回执只说明单端。
- `data/packets.ndjson`。可用字段为 `id at association flow seq auth message`。auth 是
  接收端导出的合成认证结论。message 使用业务侧消息号。
- `data/initialSides.ndjson`。可用字段为 `id at association side gate`。每项是切换前已确认
  状态，side 和 gate 与 peerViews 同义。

`src/data.mjs` 提供按来源读取原始对象的入口，`data/format.json` 保存导出字段和引用的
对应关系。

## 判断规则

**单端回执不等于双端可承接。** `peerViews` / `initialSides` 里的每一条只描述一个端点。
一条关联能承载某个方向，必须两端事实同时成立：

| 方向 | 站点侧需要 | 对端需要 |
| --- | --- | --- |
| tx（本站发出） | local send | remote receive |
| rx（本站接收） | local receive | remote send |

回程可能走另一个端点。出站调度只看出站方向的两端事实；回程状态只展示，既不
替代也不推断。任何一端收到 `withdrawn` 或 `lost`，该端所有闸门立即关闭，后续
`send`/`receive` 回执不能把它悄悄恢复，必须换新关联重新证明。

**新代确认是陆续到达的。** 一端确认新代，不代表另一端也能按新代发收。调度只看
当下这一时刻的事实，不根据“本地已确认”推断远端可用。

**按业务范围求已证实可发的线路。** 线路按 `path + epoch` 归组。一条线路对某业务
可发，要求发送侧同代的关联：

1. 在 `traffic` 中声明了该业务流；
2. 该关联方向是 tx，且两端确认都已到位；
3. 关联还在有效期内，也没有被撤销。

旧代过渡只延续它原本批准的业务流。只批准 alerts 的备用线路不会因为主用线路批准
了 archive 就继承 archive；故障切换时 archive 宁可暂挂，也不会落到只送告警的路径。

存在多条满足条件的线路时保留健康备用（`standby`），主用优先取线路顺序中最先出现
且涵盖该业务流的线路。

**接收端只交付认证成功的报文。** 报文按接收关联自己的一代做序号判定：

- 接受窗为 `[最高已收序号 - replayWidth + 1, 最高已收序号]`；
- 窗内、未收过的序号是**乱序接收**，可以交付；
- 已收过的序号是**重传**，不再交付；
- 早于窗口下界的序号是**过期**，不能作为新的业务交付；
- 认证失败在序号判定之前，即使序号在窗内或曾经出现，也只能记为未认证。

同一序号出现在另一代关联上不构成重复；同一告警跨路径重发，最终按
“同一发送身份（准许远端 + 本站源网段）+ 消息号”辨认，只交付一次，后续到达的
记为业务重复。窗内乱序且消息号不同，则正常作为新的业务交付。

## 本地发收操作

`src/cli.mjs` 每次启动都从资料目录重新装载，不写回文件。`upsert` / `remove` 只在
本次进程内替换协商或链路事件，便于反复演练。

```bash
node src/cli.mjs plan --at 19         # 该时刻的调度矩阵：生效、备用、挂起、撤销
node src/cli.mjs flows --at 19        # 每个业务流的主用/生效/备用/暂挂原因
node src/cli.mjs directions --at 19   # 每条关联方向的两端闸门与缺失确认
node src/cli.mjs receive --until 20   # 只输出接收统计、交付与逐条结论
node src/cli.mjs run --until 20       # 发送端实发/待发 + 接收端结论 + 业务状态
node src/cli.mjs watch --at 20        # 值班员视图：已生效、待确认、已撤销、暂挂、送达
node src/cli.mjs show packets         # 查看某个来源的原始记录
node src/cli.mjs upsert peerViews '{"id":"x","at":5,"association":"b-tx","side":"remote","gate":"lost"}' --run
node src/cli.mjs remove packets p-3 --run
```

`--data <目录>` 可换用另一套资料目录。发送端只把两端已确认的出站线路记为**实发**，
其余记为**待发**并给出原因；模拟接收端只处理 rx 关联上的报文，输出实发、待发、
重复处理和生效方向。

## 代码结构

- `src/scenario.mjs`：资料校验、CIDR 归一化、场景装载。
- `src/gates.mjs`：单端回执到两端闸门的解析、撤销与有效期。
- `src/schedule.mjs`：按业务范围求可发线路、备用与回程状态。
- `src/send.mjs`：出站发送闸门（实发 / 待发）。
- `src/receive.mjs`：接收端序号窗、认证、业务去重与交付。
- `src/simulator.mjs`：可替换来源的演练会话与值班员视图。
- `src/cli.mjs`：命令行入口。

测试覆盖：`test/source.test.mjs` 校验资料格式与引用；`test/schedule.test.mjs` 覆盖
双端确认、旧代范围、故障切换、紧急停用；`test/receive.test.mjs` 覆盖认证、乱序、
重传、跨代同号与跨路径重发；`test/simulator.test.mjs` 覆盖发送闸门与来源替换。
