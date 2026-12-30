FROM python:3.11-slim
WORKDIR /app/ai
COPY requirements.txt .
# 可选：--build-arg PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple（受限网络下用镜像源）
ARG PIP_INDEX_URL=https://pypi.org/simple
RUN python -m pip install --no-cache-dir --disable-pip-version-check --only-binary=:all: -i "${PIP_INDEX_URL}" -r requirements.txt
COPY service.py team.py ./
USER 65534:65534
HEALTHCHECK --interval=15s --timeout=4s --start-period=30s CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:7813/health', timeout=3)"
CMD ["python", "-m", "uvicorn", "service:app", "--host", "0.0.0.0", "--port", "7813", "--no-access-log"]
