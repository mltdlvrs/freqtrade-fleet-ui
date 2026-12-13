FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    FLEET_CONFIG_PATH=/app/fleet.config.json \
    HOST=0.0.0.0 \
    PORT=8088

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY static ./static

RUN useradd -m -u 10001 fleetui && chown -R fleetui:fleetui /app
USER fleetui

EXPOSE 8088

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import os, urllib.request; h = os.environ.get('HOST', '0.0.0.0'); h = '127.0.0.1' if h in ('0.0.0.0', '::', '') else h; p = os.environ.get('PORT', '8088'); urllib.request.urlopen(f'http://{h}:{p}/health', timeout=3)" || exit 1

CMD ["sh", "-c", "exec uvicorn app.server:app --host \"${HOST:-0.0.0.0}\" --port \"${PORT:-8088}\" --proxy-headers"]
