FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    CURA_ENGINE=/usr/local/bin/CuraEngine \
    SLICE_WORKERS=2 \
    SLICE_MAX_CPU_SEC=120 \
    SLICE_MAX_RAM_MB=2048

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-pip curl ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    useradd --system --create-home --shell /usr/sbin/nologin slicer

# Install/mount CuraEngine binary to /usr/local/bin/CuraEngine at image build or runtime.
WORKDIR /app
COPY requirements.txt .
RUN pip3 install --no-cache-dir --break-system-packages -r requirements.txt
COPY app ./app
COPY profiles ./profiles
RUN chown -R slicer:slicer /app

USER slicer
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
