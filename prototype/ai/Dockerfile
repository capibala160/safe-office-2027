FROM python:3.11-slim
WORKDIR /app/ai
COPY requirements.txt .
RUN python -m pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY service.py .
USER 65534:65534
HEALTHCHECK --interval=15s --timeout=4s --start-period=30s CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:7813/health', timeout=3)"
CMD ["python", "-m", "uvicorn", "service:app", "--host", "0.0.0.0", "--port", "7813", "--no-access-log"]
