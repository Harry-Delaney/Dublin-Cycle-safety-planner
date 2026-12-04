from django.db import DatabaseError, connection
from django.http import JsonResponse
from django.views.decorators.http import require_safe


# GET/HEAD /health/ready/ - readiness check used by the Docker healthcheck (Lab 10 Deployment).
# 200 when Django can run a query on the database, 503 when it can't.
@require_safe
def ready(request):
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
            cursor.fetchone()
    except DatabaseError:
        return JsonResponse({"status": "not ready"}, status=503)
    return JsonResponse({"status": "ready"})
