# 工作指标接 Prometheus 原始采样

适用于已有 Prometheus 或兼容现有 `GET /api/v1/query` 的 HTTPS 服务，不需要另部署 Omem 网关。不支持明文 HTTP、随规则修改请求地址、任意 PromQL、平台专有多租户头或连接共享。

1. 在 Omem **设置 → 连接 → 其他平台**配置「Prometheus 只读」，填可信 HTTPS base URL（比如 `https://monitor.example.org/prometheus`），对需要的人开放该连接。API 是 `PUT /api/auth/providers/prometheus-read/app`，请求体 `{"values":{"endpoint":"https://monitor.example.org/prometheus"}}`；已开放的连接列表中需要有 `prometheus-read`。
2. 用采集者自己的账号在**账号→连接**确认原地址并填平台发的**只读 Bearer Token**。只有管理员明确将 `allowAnonymous` 设为 `yes` 且监控网段本就允许匿名时，可不填 token；仍需个人确认连接。API 是 `POST /api/auth/connections/prometheus-read/credentials`，`values` 包含 `endpoint` 和可选的 `token`。连接只预检 `vector(1)`；有权查询哪条时序仍由 Prometheus 或现有反代决定。不要把 token 填到指标、配置示例或聊天。更换主机/反代前缀或凭据后须重新核对绑定，旧凭据不会带到新地址。
3. 取当前已有工作指标 ID。后台规则无权改绑定的选择器和采集周期。用指标编辑接口 `PUT /api/metrics/:id` 绑定一个可查到的**明确时序**：

```json
{"providerId":"prometheus:scrape-window","providerQuery":{"metric":"up","labels":{"job":"api","instance":"api.example.org:443"},"everySeconds":15,"aggregate":"min"},"schedule":"none","status":"active"}
```

`everySeconds` 是这条时序实际每隔几秒记录一个值（5 / 10 / 15 / 20 / 30 / 60），不是 Omem 轮询频率。个人连接并不等于项目有权分享其数据。要关联到项目，先确认该数据源具备该项目的共享权限；这一步仍不把个人回执或采样值写入项目图表、列表、共享详情或对外通知。标签必须足以唯一找到一条时序，`metric` 填真正的指标或已有 recording rule 名。支持 `min`、`max`、`mean`、`last`；不把计数器总值当作窗内请求量。上述 `up` 例子用最低值抓一次明确的可用性失败。对工作错误率可选用已存在的 error ratio recording rule 和 `max`，不自行把成功 HTTP 响应解释成全量业务日志已齐。

4. 实际开始时，按 [持续跟进的现有轮次](round-metric-shadow.md) 确认采样。例如 `POST /api/situation-instances/:id/metric-observation`：

```json
{"metricId":"<已有指标 ID>","policy":{"minutes":5,"dims":{},"when":"at-most","threshold":0,"minSamples":20}}
```

5 分钟 × 每 15 秒一个实测点 = 20。不用监控跟进、只想定时读，可以独立使用 `"schedule":"hourly"`；该连接器不接受长于一小时的单窗。本人在 `GET /api/metrics/providers` 可看绑定是否就绪（只是本机授权检查，不联网）。看跟进详情 `GET /api/situation-instances/:id` 的 `observation` 判定及 `measurement.value / sampleCount / dataAt`。未达最低样本时不展示确定数值。

**完整边界**：用 [Prometheus instant API 的 range vector](https://prometheus.io/docs/prometheus/latest/querying/api/#range-vectors)，只接受一个明确时序、窗口内每个槽恰好一个有效原始采样，且无 warning、info 或原生直方图。断采、重复槽、多个时序或不支持的形状为未知；没有点不等于零。覆盖说的是存储下来的采样，并非真正的逐笔业务事件都已入库。源没有单调事后修订号，旧的完整回执不重写；持续缺窗最多等到两个更新的整窗封闭后重锚到最新窗，跨缺口不声称连续。轮次详情是供本人查看的判断，不发送群消息或启动模型。

**接入仍需**：管理员确认可达的 Prometheus base URL；匿名仅适用于其信任的网络，否则发一个限制到查询权限/适当租户的只读凭据；确认实际指标名、能唯一定位的标签与采样周期。测试使用官方响应形状的合成数据，未验证任何具体线上网关。
