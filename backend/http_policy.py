"""Browser origin and payload boundaries for Fieldshift API writes."""

from starlette.datastructures import Headers
from starlette.responses import JSONResponse

# Even a 2,000-character note with every character encoded as a JSON surrogate
# pair fits inside this limit, with room for the rest of the submission.
MAX_WRITE_BYTES = 32 * 1024


class LocalWritePolicy:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (scope["type"] != "http" or scope["method"] in {"GET", "HEAD", "OPTIONS"}
                or not scope["path"].startswith("/api/")):
            return await self.app(scope, receive, send)

        headers = Headers(scope=scope)
        # TrustedHostMiddleware checks the host before this policy runs.
        public = scope["app"].state.public_demo
        # Vercel terminates HTTPS before invoking the Python function. Validate
        # the browser's external origin against the explicitly trusted Host.
        scheme = "https" if public else scope["scheme"]
        host = headers["host"].lower().removesuffix(":443" if scheme == "https" else ":80")
        origins = headers.getlist("origin")
        expected = headers.getlist("x-fieldshift-office")
        if ((origins and origins != [f"{scheme}://{host}"]) or
                headers.get("sec-fetch-site") in {"cross-site", "same-site"}):
            error = (403, "Use the same Fieldshift address to change this office.")
        elif (origins or headers.get("sec-fetch-site")) and not expected:
            # A cached pre-upgrade browser can reconnect before its new service
            # worker takes control. Keep that queue on-device until office review.
            error = (428, "Reopen Fieldshift online and review the original office before syncing.")
        elif not public and expected and expected != [getattr(scope["app"].state, "office_id", None)]:
            error = (412, "This is a different office. Return to the original office to sync saved work.")
        elif (scope["method"] in {"POST", "PUT", "PATCH"} and
              headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json"):
            error = (415, "Use application/json for office updates.")
        else:
            error = None
        if error:
            return await JSONResponse({"detail": error[1]}, status_code=error[0],
                                      headers={"Cache-Control": "no-store"})(scope, receive, send)

        # Read only a bounded write before FastAPI parses JSON. This also
        # handles clients that stream data without sending Content-Length.
        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            chunk = message.get("body", b"")
            if len(body) + len(chunk) > MAX_WRITE_BYTES:
                return await JSONResponse({"detail": "The office update exceeds 32 KiB."}, status_code=413,
                                          headers={"Cache-Control": "no-store"})(scope, receive, send)
            body.extend(chunk)
            if not message.get("more_body"):
                break

        buffered = {"type": "http.request", "body": bytes(body), "more_body": False}
        async def buffered_receive():
            nonlocal buffered
            if buffered is None:
                return await receive()
            message, buffered = buffered, None
            return message

        await self.app(scope, buffered_receive, send)
