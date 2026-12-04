# Multi-stage build (Lab 10 Deployment): the builder compiles wheels with the build tools,
# and the final image only gets the wheels plus the runtime GDAL/GEOS/PROJ libraries.

# Stage 1: builder. Build tools and -dev headers stay in this stage and are not shipped.
FROM python:3.12-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential libgdal-dev libgeos-dev libproj-dev \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip wheel --no-cache-dir --wheel-dir /wheels -r requirements.txt

# Stage 2: runtime. Only the shared libraries GeoDjango loads at run time (package names are
# for Debian 13 "trixie", which python:3.12-slim is built on).
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
        libgdal36 libgeos-c1t64 libproj25 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=builder /wheels /wheels
COPY requirements.txt .
RUN pip install --no-cache-dir --no-index --find-links=/wheels -r requirements.txt \
    && rm -rf /wheels

# The app files are owned by root and read-only to appuser; only staticfiles is writable
COPY . .

RUN useradd --create-home appuser \
    && mkdir -p /app/staticfiles \
    && chown appuser:appuser /app/staticfiles
USER appuser

EXPOSE 8000
ENTRYPOINT ["sh", "/app/docker/entrypoint.sh"]
CMD ["gunicorn", "config.wsgi:application", "--bind", "0.0.0.0:8000", "--workers", "3", "--access-logfile", "-"]
