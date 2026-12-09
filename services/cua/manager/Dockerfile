FROM docker:29.7.2-cli AS docker-cli
FROM python:3.13.15-slim-trixie@sha256:7c61056e61ac89e852de05f3dc6fa51a6dd2181797bceed46aa725dd7cb2cd3b
RUN pip install --no-cache-dir aiohttp==3.14.5 mcp-proxy==0.15.2
RUN python - <<'PY'
import hashlib
import shutil
import subprocess
import urllib.request

url = "https://github.com/trycua/cua/releases/download/cua-spaces-v0.9.4/cua-spaces-0.9.4-linux-x64.deb"
urllib.request.urlretrieve(url, "/tmp/cua.deb")
with open("/tmp/cua.deb", "rb") as package:
    digest = hashlib.file_digest(package, "sha256").hexdigest()
if digest != "2acc8a38f7bc1f457acfcdd41ba404d08ae7e6f821a1773134aceff64e1fe74a":
    raise SystemExit("Cua Spaces package checksum mismatch")
subprocess.run(["dpkg-deb", "--extract", "/tmp/cua.deb", "/tmp/cua-package"], check=True)
shutil.copy2("/tmp/cua-package/opt/Cua Spaces/resources/native/cua", "/usr/local/bin/cua")
shutil.rmtree("/tmp/cua-package")
import os
os.remove("/tmp/cua.deb")
PY
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
COPY manager.py /app/manager.py
ENV HOME=/data DO_NOT_TRACK=1 CUA_TELEMETRY=0 DOCKER_HOST=unix:///run/cua-docker/docker.sock
WORKDIR /data
CMD ["python", "/app/manager.py"]
