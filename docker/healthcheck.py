# Docker healthcheck for the web service: asks Django if it is ready (database reachable).
# Host and X-Forwarded-Proto are set so ALLOWED_HOSTS and the HTTPS redirect (production)
# don't reject this plain-HTTP request from inside the container.
import os
import urllib.request

host = os.environ.get("DJANGO_ALLOWED_HOSTS", "localhost").split(",")[0].strip()
request = urllib.request.Request(
    "http://127.0.0.1:8000/health/ready/",
    headers={"Host": host, "X-Forwarded-Proto": "https"},
)
urllib.request.urlopen(request, timeout=3).close()
