# 工业物联网 MQTT 消息收发与代理服务 (`ssp-cap-iot-mqtt-messaging-service`)

## 面向产品的业务能力说明

- **核心能力**：面向工业物联网（IIoT）场景的离线完整 MQTT 协议栈服务（预装 `aedes`、`mqtt`、`mqtt-packet`），支持 MQTT 3.1.1 / 5.0 客户端连接、QoS 0/1/2 消息发布与单次订阅捕获、二进制与中文 UTF-8 载荷安全日志记录、以及嵌入式本地代理闭环检测。
- **适用边界**：所有租户连接配置仅持久化在 `--data/<store_dir>/connections.json` 内；代理地址严格限定 `mqtt://`、`mqtts://`、`ws://`、`wss://` 协议白名单，发布主题严格拦截 MQTT 通配符（`+`、`#`）与 NUL 字符，鉴权错误自动脱敏密码。
- **已知限制**：
  - **仅本地模拟（未连接生产外部凭证）**：当前无网 Linux 双架构交付验收基于预装嵌入式 `aedes` 本地 TCP 代理（`127.0.0.1` 随机端口）验证真实 MQTT QoS 1 收发、错误密码鉴权拒收、通配符发布拦截及非法协议阻断；生产对接工业 Broker 需提供目标地址与账号凭据。
  - MQTT 5.0 高级订阅选项（`noLocal` / `retainAsPublished`）在嵌入式代理桥接模式下按 3.1.1 语义执行并输出警告。

## 面向系统的标准调用接口

### CLI 调用

```bash
node bin/cli.mjs --data /path/to/tenant-data --self-check
node bin/cli.mjs --data /path/to/tenant-data list-tools
node bin/cli.mjs --data /path/to/tenant-data call mqtt_client_pubsub --input '{"action":"list_profiles"}'
```

### MCP (stdio) 调用

```bash
node bin/mcp.mjs --data /path/to/tenant-data
```

### 暴露工具：`mqtt_client_pubsub`

- `action`: `list_profiles` | `save_profile` | `publish` | `subscribe_once` | `broker_roundtrip_check`
- `store_dir`: 相对 `--data` 沙箱目录的 MQTT 状态子目录（默认 `mqtt`，禁止路径穿越）
- `broker_url`: 目标代理地址（仅允许 `mqtt://`、`mqtts://`、`ws://`、`wss://`）
- `topic` / `payload` / `qos` (`0`/`1`/`2`) / `retain` / `encoding` (`utf8`/`base64`)
- `username` / `password` / `timeout_ms`
