# PHP 框架 AST 接口文档提取、OpenAPI 3.0 校验与 Apifox 同步服务 (`ssp-cap-php-openapi-apifox-sync`)

> 验证说明：**仅本地模拟（未连接生产外部凭证）**。PHP AST 静态扫描与 OpenAPI 3.0 Schema 校验为 100% 离线真实运行，Apifox 导入同步测试基于同进程 `127.0.0.1` 模拟 Apifox REST 服务完成。

## 能力概述

完整离线打包 6 个直接依赖及其传递依赖（`php-parser@3.7.0`、`ajv@8.21.0`、`ajv-draft-04@1.0.0`、`ajv-formats@3.0.1`、`@apidevtools/openapi-schemas@2.1.0`、`picomatch@4.0.7`）：
- `php_openapi_extract_and_validate`：离线解析 Laravel / ThinkPHP / Hyperf / Symfony PHP 路由与控制器，产出经 OpenAPI 3.0 Schema 校验的文档与确定性端点指纹
- `apifox_openapi_sync`：向 Apifox `/v1/projects/:id/import-openapi` 同步 OpenAPI 文档，并在租户 `--data/.ssp-apifox-store` 内维护 SQLite 基线

## 安全与多租户隔离

- 扫描目录严格限定在 `--data` 沙箱内；SQLite 状态存储固定在独立子目录 `--data/.ssp-apifox-store/apifox-state/state.sqlite` 并通过 `lstat` 拒绝符号链接（`STORAGE_UNSAFE`）。
- Apifox 凭据仅通过 `APIFOX_ACCESS_TOKEN` 注入，401/422 报错体自动将令牌脱敏为 `***`。

## 快速使用

```bash
node bin/cli.mjs --self-check --data /tmp/tenant-a
node bin/cli.mjs --tool php_openapi_extract_and_validate --data /tmp/tenant-a \
  --input '{"project_dir":"workspace/laravel-app"}'
node bin/mcp.mjs --data /tmp/tenant-a
```
