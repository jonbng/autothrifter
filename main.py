import asyncio
import os
import threading
import time
from contextlib import asynccontextmanager
from functools import lru_cache
from typing import Annotated

import cv2
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from supabase import AsyncClient, acreate_client

load_dotenv()


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Camera is started lazily on first request; nothing to warm up here.
    try:
        yield
    finally:
        _camera.stop()


app = FastAPI(title="autothrifter", lifespan=lifespan)

# The frontend runs on a different origin (typically http://localhost:3000)
# and the user also points their deployed UI at this API, so allow any origin
# for the camera/health endpoints. Tighten this once auth is in place.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@lru_cache
def _supabase_config() -> tuple[str, str]:
    url = os.environ["SUPABASE_URL"]
    key = os.environ["SUPABASE_SECRET_KEY"]
    return url, key


async def get_supabase() -> AsyncClient:
    url, key = _supabase_config()
    return await acreate_client(url, key)


SupabaseDep = Annotated[AsyncClient, Depends(get_supabase)]


@app.get("/")
def read_root():
    return {"status": "ok"}


@app.get("/health/supabase")
async def supabase_health(db: SupabaseDep):
    # Cheap round-trip: ask PostgREST for the current auth session.
    # Replace with a real table query once the schema exists.
    return {"connected": db is not None}


# ---------------------------------------------------------------------------
# Camera streaming
# ---------------------------------------------------------------------------
#
# A single shared camera reader runs in a background thread so multiple HTTP
# clients (e.g. several browser tabs) can subscribe without fighting over the
# underlying V4L device. Each request gets the latest encoded JPEG off a
# condition variable; slow consumers simply drop frames.

_CAMERA_INDEX = int(os.environ.get("CAMERA_INDEX", "0"))
_CAMERA_WIDTH = int(os.environ.get("CAMERA_WIDTH", "640"))
_CAMERA_HEIGHT = int(os.environ.get("CAMERA_HEIGHT", "480"))
_CAMERA_FPS = float(os.environ.get("CAMERA_FPS", "20"))
_JPEG_QUALITY = int(os.environ.get("CAMERA_JPEG_QUALITY", "80"))


class _CameraBroadcaster:
    """Owns a cv2.VideoCapture and publishes the latest JPEG frame."""

    def __init__(self, index: int) -> None:
        self._index = index
        self._lock = threading.Lock()
        self._condition = threading.Condition(self._lock)
        self._frame: bytes | None = None
        self._frame_id = 0
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._error: str | None = None

    def start(self) -> None:
        with self._lock:
            if self._thread and self._thread.is_alive():
                return
            self._stop.clear()
            self._error = None
            self._thread = threading.Thread(
                target=self._run, name="camera-capture", daemon=True
            )
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread:
            thread.join(timeout=2.0)
        self._thread = None

    def _run(self) -> None:
        capture = cv2.VideoCapture(self._index)
        if not capture.isOpened():
            with self._condition:
                self._error = f"could not open camera index {self._index}"
                self._condition.notify_all()
            return

        capture.set(cv2.CAP_PROP_FRAME_WIDTH, _CAMERA_WIDTH)
        capture.set(cv2.CAP_PROP_FRAME_HEIGHT, _CAMERA_HEIGHT)
        capture.set(cv2.CAP_PROP_FPS, _CAMERA_FPS)

        encode_params = [int(cv2.IMWRITE_JPEG_QUALITY), _JPEG_QUALITY]
        try:
            while not self._stop.is_set():
                ok, frame = capture.read()
                if not ok:
                    # Transient read failure — back off briefly and retry.
                    time.sleep(0.05)
                    continue
                ok, buffer = cv2.imencode(".jpg", frame, encode_params)
                if not ok:
                    continue
                with self._condition:
                    self._frame = buffer.tobytes()
                    self._frame_id += 1
                    self._condition.notify_all()
        finally:
            capture.release()
            with self._condition:
                self._frame = None
                self._condition.notify_all()

    def snapshot(self, timeout: float = 2.0) -> bytes:
        self.start()
        deadline = time.monotonic() + timeout
        with self._condition:
            while self._frame is None:
                if self._error:
                    raise RuntimeError(self._error)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("no camera frame available")
                self._condition.wait(timeout=remaining)
            return self._frame

    def frames(self):
        """Yield encoded JPEG bytes as new frames arrive."""
        self.start()
        last_id = 0
        while True:
            with self._condition:
                while self._frame_id == last_id and not self._stop.is_set():
                    if self._error:
                        raise RuntimeError(self._error)
                    self._condition.wait(timeout=1.0)
                if self._stop.is_set() or self._frame is None:
                    return
                last_id = self._frame_id
                frame = self._frame
            yield frame


_camera = _CameraBroadcaster(_CAMERA_INDEX)

_BOUNDARY = "autothrifterframe"


async def _mjpeg_generator():
    """Async wrapper around the blocking frame queue.

    Using asyncio.to_thread keeps the event loop responsive while we wait on
    the condition variable inside the broadcaster.
    """
    frames = _camera.frames()
    try:
        while True:
            try:
                frame = await asyncio.to_thread(next, frames, None)
            except RuntimeError as exc:
                raise HTTPException(status_code=503, detail=str(exc)) from exc
            if frame is None:
                return
            yield (
                b"--" + _BOUNDARY.encode() + b"\r\n"
                b"Content-Type: image/jpeg\r\n"
                b"Content-Length: " + str(len(frame)).encode() + b"\r\n\r\n"
                + frame + b"\r\n"
            )
    finally:
        frames.close()


@app.get("/camera/stream")
async def camera_stream():
    """Live MJPEG stream. Consume via `<img src="…/camera/stream">`."""
    return StreamingResponse(
        _mjpeg_generator(),
        media_type=f"multipart/x-mixed-replace; boundary={_BOUNDARY}",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/camera/snapshot")
async def camera_snapshot():
    """Single JPEG snapshot. Useful as a fallback / for previews."""
    try:
        frame = await asyncio.to_thread(_camera.snapshot)
    except TimeoutError as exc:
        raise HTTPException(status_code=504, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return Response(content=frame, media_type="image/jpeg")
