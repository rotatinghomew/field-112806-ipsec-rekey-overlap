# 站点 IPsec 换钥中的双端承接

IPsec 演练用协商摘要和安全关联序号模拟数据面，不进行外网连通或加密报文构造。

使用 Node.js 22.23.4。运行 `npm test` 检查资料，运行 `npm run data` 查看数据源及记录数。
`npm run data -- traffic` 只输出这个来源的记录。

## 输入资料

每个来源使用 UTF-8 NDJSON，每行一个对象。id 为源内的记录或业务标识，是否可重复由来源定义决定。多来源记录按各自时间字段解释。

- `data/traffic.ndjson`。可用字段为 `id kind source destination peer`。id 表示一种业务流；peer 是业务准许的远端。
- `data/associations.ndjson`。可用字段为 `id path direction epoch traffic until replayWidth`。direction 是从站点看 tx 或 rx。traffic 是关联准许的业务流，replayWidth 表示序号窗口宽度。
- `data/peerViews.ndjson`。可用字段为 `id at association side gate`。side 为 local 或 remote，gate 为 receive、send、withdrawn 或 lost。回执说明单端。
- `data/packets.ndjson`。可用字段为 `id at association flow seq auth message`。auth 是接收端导出的合成认证结论。message 使用业务侧消息号。
- `data/initialSides.ndjson`。可用字段为 `id at association side gate`。每项是切换前已确认状态，side 和 gate 与 peerViews 同义。

`src/data.mjs` 提供按来源读取原始对象的入口，`data/format.json` 保存导出字段和引用的对应关系。
