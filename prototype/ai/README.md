# 本地 FastAPI 向量与模型服务

从仓库根目录运行。服务与业务端使用同一份 BGE 模型。首次安装先执行 `node prototype/scripts/download-bge.cjs` 准备模型，已有模型可直接启动。

### 本机启动

使用装有 FastAPI、Uvicorn、HTTPX 和 Pydantic 2 的 Python 3.11 或更高版本（本机实测 Python 3.14 + fastapi 0.136.3 / uvicorn 0.49.0）。第一窗口启动推理服务，复用项目的 Node ONNX 引擎。

Git Bash：

```bash
SAFE_OFFICE_AI_ENGINE=node py -3 -m uvicorn service:app --app-dir prototype/ai --host 127.0.0.1 --port 7814 --no-access-log
```

PowerShell：

```powershell
$env:SAFE_OFFICE_AI_ENGINE = "node"
py -3 -m uvicorn service:app --app-dir prototype/ai --host 127.0.0.1 --port 7814 --no-access-log
```

> ⚠️ Git Bash 里的 `python` 可能是 MSYS2 自带、未安装 FastAPI 的 Python，请用 Windows Python 启动器 `py -3`（或确认 `python -c "import fastapi"` 成功）。
> ⚠️ 本地示例端口用 **7814**，不要用 **7813**：部署文档（`deploy/docker-compose.enterprise.yml`）里 7813 是服务器上的企业隔离实例端口。容器内 `ai` 服务仍固定监听 7813，但只在 internal 网络内，不发布到宿主机，因此与宿主机端口不冲突。

第二窗口查询健康状态并启动业务端。

Git Bash：

```bash
curl -s http://127.0.0.1:7814/health
SAFE_OFFICE_BGE_URL=http://127.0.0.1:7814 npm --prefix prototype start
```

PowerShell：

```powershell
Invoke-RestMethod http://127.0.0.1:7814/health
$env:SAFE_OFFICE_BGE_URL = "http://127.0.0.1:7814"
npm --prefix prototype start
```

如需 Python 原生 ONNX 引擎，在独立 Python 环境安装 `py -3 -m pip install -r prototype/ai/requirements.txt`，清除 `SAFE_OFFICE_AI_ENGINE` 后启动 Uvicorn。

### Docker Compose

```powershell
docker compose -f docker-compose.yml -f docker-compose.ai.yml up -d --build
```

沿用业务端登录配置。推理服务使用 Python 原生引擎，模型只读挂载，端口仅在内部网络访问。向量接口接收分词编号，编号可还原文本，仅使用可信内部地址。

### 验证

在设置了 `SAFE_OFFICE_BGE_URL` 的窗口执行 `node --test prototype/test/bge.test.cjs prototype/test/bge-index.test.cjs`。健康接口的 `completed` 统计已完成的实际推理次数。服务异常时业务端自动使用内置模型，30 秒后下次未命中缓存的请求重试（`SAFE_OFFICE_BGE_RETRY_MS` 可覆盖冷却毫秒数，仅供测试/调试）。清除 URL 后重启业务端即可单独使用 Node。

桥接专项测试（不需要启动 FastAPI，用本地假服务验证协议、校验与回退；需要已下载 BGE 模型）：

```bash
node --test prototype/test/bge-ai-bridge.test.cjs
```

启动本机 FastAPI 后，追加服务端入参校验、并发与向量一致性测试（未设置该变量时这组测试自动跳过）：

```bash
SAFE_OFFICE_AI_TEST_URL=http://127.0.0.1:7814 node --test prototype/test/bge-ai-bridge.test.cjs
```

### 启用统一模型网关

本地启动前，在 FastAPI 进程环境中设置以下变量。使用项目 requirements.txt 安装依赖，Node ONNX 模式也需要 httpx。

| 变量 | 值 |
| --- | --- |
| SAFE_OFFICE_AI_TOKEN | 随机生成的内部令牌，单独保管 |
| SAFE_OFFICE_AI_UPSTREAM_ENDPOINT | 供应商 OpenAI 兼容基础地址，通常以 /v1 结尾 |
| SAFE_OFFICE_AI_UPSTREAM_KEY | 供应商密钥 |
| SAFE_OFFICE_LLM_MODEL / SAFE_OFFICE_REVIEW_MODEL | 主模型、可选复核模型，两个进程名称一致 |
| SAFE_OFFICE_AI_CONCURRENCY | 单进程连接上限，默认 4，最多 32，排队超过 5 秒返回 503 |
| SAFE_OFFICE_LLM_TIMEOUT_MS | 模型请求超时毫秒数，默认 60000 |

本机 Node 的 SAFE_OFFICE_LLM_ENDPOINT 设为 http://127.0.0.1:7814/v1，SAFE_OFFICE_LLM_KEY 设为上述内部令牌。规划、生成、审查和对话共用该入口。网关仅允许配置的模型名，连接失败时由现有业务层处理。向量地址仍使用不含 /v1 的 SAFE_OFFICE_BGE_URL。

Docker 部署时，prototype/config.env 内保留原供应商 SAFE_OFFICE_LLM_ENDPOINT、SAFE_OFFICE_LLM_KEY 和模型名，另设 SAFE_OFFICE_AI_TOKEN。以下命令会将业务容器的端点和凭据替换为内部地址和令牌，给 AI 容器增加出站网络。宿主机无需发布推理端口。

```powershell
docker compose --env-file prototype/config.env -f docker-compose.yml -f docker-compose.ai.yml -f docker-compose.gateway.yml up -d --build
```

普通对话使用 POST /api/chat 并传入 stream: true。返回逐行 JSON，delta 为增量，done 为真时的 reply 为完整回复，error 或缺少结束帧表示失败。写作请求经过完整校验后返回 JSON。

单个 Node 服务在启动时恢复 SQLite 中已确认的后台任务。SAFE_OFFICE_AGENT_WORKERS 默认 2，SAFE_OFFICE_AGENT_PARALLELISM 默认 3。暂停在当前批次完成后生效，失败步骤需要人工重试。双模型竞争计划中的讨论步骤将意见编号、角色、风险和核验状态发给两个模型复核。审批节点仍需人工处理。

本机网关联调使用临时端口和模拟供应商，需已下载 BGE 模型。在仓库根目录运行：

```powershell
$env:SAFE_OFFICE_AI_TEST_PYTHON = (Get-Command python).Source
node --test prototype/test/ai-gateway.test.cjs
```

### openJiuwen 专家交叉会审

在可信的 agent-core 0.1.19 源码目录中加载 MessageEnvelope 与 SubscriptionManager。FastAPI 使用独立的规则函数处理证据核查、风险复核和反向质询。每个节点都需要 BGE 模型。使用已配置 SAFE_OFFICE_AI_TOKEN 的 PowerShell 启动，业务进程与各个节点使用相同的内部令牌。

```powershell
$env:SAFE_OFFICE_JIUWEN_ROOT = "C:\Users\Lenovo\Desktop\openJiuwen\agent-core"
$env:SAFE_OFFICE_AI_ENGINE = "node"
python -B -m uvicorn service:app --app-dir prototype/ai --host 127.0.0.1 --port 7814 --no-access-log
```

另开窗口用不同端口运行第二个节点。业务端在 prototype/config.env 设置 SAFE_OFFICE_TEAM_NODES=http://127.0.0.1:7814,http://127.0.0.1:7815，重启后在工作台选择「协作 · 专家交叉会审」。管理员可在最近任务下检查节点。部署至容器时需把可信 agent-core 目录只读挂载到 AI 容器并配置对应的容器内路径。

仅专家模式的会审步骤把任务编号、复核主题、意见编号、风险等级、核验状态与引用定位标记发送至配置节点。留空时使用本地会审。已配置时，节点失败会转交其他节点，全部失败则阻断该步骤。重试时校验意见摘要并复用已完成的复核。单个 Node 进程持有 SQLite，按账号和项目串行执行同一项目的任务。工作台通过 run-stream 按消息编号续读成员事件。

管理员可在专家模式输入「鸿蒙设备巡检」。配对端请求 /api/phone/state 时刷新最近一次心跳，平台由 User-Agent 自报，60 秒后标为过期。SFC1 仍由原配对与设备确认流程处理。

设置 SAFE_OFFICE_AI_TEST_PYTHON 为 Python 可执行文件绝对路径并设置 SAFE_OFFICE_JIUWEN_ROOT 后，执行 `node --test prototype/test/agent-center.test.cjs` 可启动两个临时节点进行专项验收。
