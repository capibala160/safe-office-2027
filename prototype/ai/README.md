# 本地 FastAPI 向量服务

从仓库根目录运行。服务与业务端使用同一份 BGE 模型。首次安装先执行 `node prototype/scripts/download-bge.cjs` 准备模型，已有模型可直接启动。

### 本机启动

使用装有 FastAPI、Uvicorn 和 Pydantic 2 的 Python 3.11 或更高版本（本机实测 Python 3.14 + fastapi 0.136.3 / uvicorn 0.49.0）。第一窗口启动推理服务，复用项目的 Node ONNX 引擎。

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
