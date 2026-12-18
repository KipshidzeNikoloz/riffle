FROM python:3.13-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    RIFFLE_DATA_DIR=/data

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY backend ./backend
COPY web ./web

VOLUME ["/data"]
EXPOSE 8768

CMD ["uvicorn", "backend.app:app", "--host", "0.0.0.0", "--port", "8768"]
