import logging

from rest_framework import status
from rest_framework.exceptions import APIException, ValidationError
from rest_framework.response import Response
from rest_framework.views import exception_handler

logger = logging.getLogger(__name__)


# The one error format the whole API uses:
# {"error": {"code": "not_found", "message": "Not found.", "details": null}}
# code is a fixed word the JS can check, message is shown to the user, and details holds
# extra data (e.g. which fields were invalid, or how long to wait when throttled).
def error_body(code, message, details=None):
    return {"error": {"code": code, "message": message, "details": details}}


# Raised when the routing server can't give us a route (see score_routes)
class ServiceUnavailable(APIException):
    status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    default_detail = "The routing service is unavailable. Try again later."
    default_code = "service_unavailable"


# Codes for errors that Django raises rather than DRF (Http404, PermissionDenied)
CODES_BY_STATUS = {
    status.HTTP_403_FORBIDDEN: "permission_denied",
    status.HTTP_404_NOT_FOUND: "not_found",
}


# Set as EXCEPTION_HANDLER in settings. DRF's own handler builds the response (status,
# headers such as Retry-After), then the body is rewritten into the shared format.
# Anything DRF doesn't handle is a bug: it's logged with its traceback and the client
# gets a plain 500 with no internal detail.
def api_exception_handler(exc, context):
    response = exception_handler(exc, context)

    if response is None:
        view = context.get("view")
        logger.error("Unhandled error in %s", type(view).__name__, exc_info=exc)
        return Response(
            error_body("server_error", "Something went wrong on the server. Please try again."),
            status=status.HTTP_500_INTERNAL_SERVER_ERROR,
        )

    if isinstance(exc, APIException):
        code = exc.default_code
    else:
        code = CODES_BY_STATUS.get(response.status_code, "error")

    if isinstance(exc, ValidationError):
        # Field errors, e.g. {"hazard_type": ["\"lava\" is not a valid choice."]}
        message, details = "Some of the data sent is invalid.", response.data
    else:
        message, details = str(response.data.get("detail", "")), None
        if getattr(exc, "wait", None) is not None:
            details = {"wait_seconds": exc.wait}  # Throttled: seconds until the next try

    response.data = error_body(code, message, details)
    return response
