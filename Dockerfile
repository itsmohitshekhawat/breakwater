# Breakwater: small CPU-only image. The AI models are called over an API.
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt
COPY app ./app
COPY attacks ./attacks
COPY data ./data
RUN useradd -r -u 10001 breakwater && mkdir -p /var/lib/breakwater && chown breakwater /var/lib/breakwater
USER breakwater
ENV BUDGET_DB=/var/lib/breakwater/budget.sqlite
EXPOSE 8000
HEALTHCHECK --interval=60s --timeout=5s CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8000/health')"
# One worker on purpose: conversations are kept in this process's memory.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips", "*"]
