FROM python:3.13-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    RIFFLE_DATA_DIR=/data

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && \
    groupadd --gid 1000 riffle && \
    useradd --uid 1000 --gid 1000 --create-home riffle

COPY entrypoint.py /app/entrypoint.py
COPY backend ./backend
COPY web ./web

RUN mkdir -p /data && chown -R riffle:riffle /app /data

VOLUME ["/data"]
EXPOSE 8768

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import sys, urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8768/api/health', timeout=4).status == 200 else 1)"

ENTRYPOINT ["python", "/app/entrypoint.py"]
