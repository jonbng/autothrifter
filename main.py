import asyncio
import json
import logging
import math
import os
from pathlib import Path
import threading
import time
import traceback
from contextlib import asynccontextmanager
from functools import lru_cache
from threading import Condition, Event, Lock, Thread
from typing import Annotated, Any

import cv2
import httpx
from dotenv import load_dotenv
from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field
from supabase import AsyncClient, acreate_client

load_dotenv()

# ---------------------------------------------------------------------------
# Python 3.13 workaround: lerobot.policies.__init__ eagerly imports
# GrootPolicy, whose groot_n1.py has a dataclass with a non-default field
# after a default — illegal in 3.13's stricter enforcement. Stub out the
# groot subpackage before any lerobot import so the rest of the library
# loads fine. The stub is harmless on older Pythons (setdefault won't
# override an already-imported real module).
# ---------------------------------------------------------------------------
import sys as _sys
import types as _types

for _mod_name in (
    "lerobot.policies.groot",
    "lerobot.policies.groot.configuration_groot",
    "lerobot.policies.groot.modeling_groot",
    "lerobot.policies.groot.groot_n1",
):
    _stub = _types.ModuleType(_mod_name)
    if _mod_name == "lerobot.policies.groot":
        _stub.__path__ = []  # make it a package
    if _mod_name == "lerobot.policies.groot.configuration_groot":
        _stub.GrootConfig = type("GrootConfig", (), {})  # type: ignore[attr-defined]
    if _mod_name == "lerobot.policies.groot.modeling_groot":
        _stub.GrootPolicy = type("GrootPolicy", (), {})  # type: ignore[attr-defined]
    _sys.modules.setdefault(_mod_name, _stub)

del _sys, _types, _stub, _mod_name

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Pre-load the VLA model on startup so task/start is instant.
    # Runs in a thread to avoid blocking the event loop.
    try:
        await asyncio.to_thread(_inference.warmup)
    except Exception:  # noqa: BLE001
        logger.exception("model warmup failed – inference will load on first use")
    try:
        yield
    finally:
        # Stop inference first so it cleanly releases the cameras and
        # disables motor torque before we tear down the broadcasters.
        try:
            _inference.stop()
        except Exception:  # noqa: BLE001
            logger.exception("error stopping inference on shutdown")
        _camera.stop()
        _robot.stop()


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


@app.post("/new-scan")
async def start_scan(db: SupabaseDep):
    result = await db.table("scans").insert({}).execute()
    scan = result.data[0]
    return {"id": scan["id"]}


# ---------------------------------------------------------------------------
# Camera streaming
# ---------------------------------------------------------------------------
#
# A single shared camera reader runs in a background thread so multiple HTTP
# clients (e.g. several browser tabs) can subscribe without fighting over the
# underlying V4L device. Each request gets the latest encoded JPEG off a
# condition variable; slow consumers simply drop frames.

_CAMERA_INDEX = int(os.environ.get("CAMERA_INDEX", "2"))
_CAMERA_WIDTH = int(os.environ.get("CAMERA_WIDTH", "640"))
_CAMERA_HEIGHT = int(os.environ.get("CAMERA_HEIGHT", "480"))
_CAMERA_FPS = float(os.environ.get("CAMERA_FPS", "20"))
_JPEG_QUALITY = int(os.environ.get("CAMERA_JPEG_QUALITY", "80"))


class _CameraBroadcaster:
    """Owns a cv2.VideoCapture and publishes the latest JPEG frame.

    Has two modes:
      * owned (default): an internal capture thread holds ``cv2.VideoCapture``
        and pushes frames into the condition variable.
      * external: the capture thread is stopped (releasing the device) and
        frames are supplied from outside via :meth:`publish`. Used during
        inference, when the inference loop owns the V4L handle via lerobot
        and re-broadcasts its head frame into this broadcaster.
    """

    def __init__(self, index: int) -> None:
        self._index = index
        self._lock = threading.Lock()
        self._condition = threading.Condition(self._lock)
        self._frame: bytes | None = None
        self._frame_id = 0
        self._thread: threading.Thread | None = None
        # Capture-thread stop signal. Set on final shutdown *and* on a mode
        # switch to external (the capture thread dies either way). Cleared
        # again on the next :meth:`start`.
        self._stop = threading.Event()
        # Final broadcaster shutdown. Consumers bail out when this is set;
        # a mode switch doesn't trip it, so subscribers stay connected and
        # just wait for the next published frame from whichever producer.
        self._shutdown = threading.Event()
        self._error: str | None = None
        self._owned = True

    def start(self) -> None:
        with self._lock:
            if self._shutdown.is_set():
                return
            if not self._owned:
                return
            if self._thread and self._thread.is_alive():
                return
            self._stop.clear()
            self._error = None
            self._thread = threading.Thread(
                target=self._run, name="camera-capture", daemon=True
            )
            self._thread.start()

    def stop(self) -> None:
        self._shutdown.set()
        self._stop.set()
        # Wake all generators blocked on the condition *before* joining the
        # capture thread — otherwise ``to_thread(next, gen)`` workers in the
        # asyncio thread pool sit in ``condition.wait()`` for up to 1 s and
        # uvicorn hangs waiting for them on Ctrl-C.
        with self._condition:
            self._condition.notify_all()
        thread = self._thread
        if thread:
            thread.join(timeout=2.0)
        self._thread = None

    def set_owned_mode(self, owned: bool) -> None:
        """Switch between internal capture and externally-published modes.

        When flipping to external, the capture thread is torn down so the
        V4L device is released. When flipping back, subscribers auto-start
        the capture thread again on their next call to :meth:`frames` /
        :meth:`snapshot`.
        """
        with self._lock:
            if self._owned == owned:
                return
            self._owned = owned
            if not owned:
                # Clear the last frame so subscribers block until the
                # external producer pushes a fresh one (otherwise they'd
                # see the stale frame from before the handoff).
                self._frame = None
                self._error = None
        if not owned:
            # Stop the capture thread but leave `_shutdown` clear so
            # subscribers keep waiting on the condition variable.
            self._stop.set()
            thread = self._thread
            if thread:
                thread.join(timeout=2.0)
            self._thread = None

    def publish(self, frame_bytes: bytes) -> None:
        """Push a JPEG-encoded frame into the condition variable."""
        with self._condition:
            self._frame = frame_bytes
            self._frame_id += 1
            self._error = None
            self._condition.notify_all()

    def _run(self) -> None:
        # Suppress noisy OpenCV warnings when camera hardware is absent.
        prev_log = os.environ.get("OPENCV_LOG_LEVEL")
        os.environ["OPENCV_LOG_LEVEL"] = "SILENT"
        try:
            capture = cv2.VideoCapture(self._index)
        finally:
            if prev_log is None:
                os.environ.pop("OPENCV_LOG_LEVEL", None)
            else:
                os.environ["OPENCV_LOG_LEVEL"] = prev_log
        if not capture.isOpened():
            logger.warning("camera index %d unavailable", self._index)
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
                # Only blank the frame if we're still the owning producer —
                # otherwise set_owned_mode(False) already cleared it and the
                # external producer may have published fresh data.
                if self._owned:
                    self._frame = None
                self._condition.notify_all()

    def snapshot(self, timeout: float = 2.0) -> bytes:
        self.start()
        deadline = time.monotonic() + timeout
        with self._condition:
            while self._frame is None:
                if self._shutdown.is_set():
                    raise RuntimeError("camera broadcaster shut down")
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
                while (
                    self._frame_id == last_id
                    and not self._shutdown.is_set()
                ):
                    if self._error:
                        raise RuntimeError(self._error)
                    self._condition.wait(timeout=1.0)
                if self._shutdown.is_set():
                    return
                if self._frame is None:
                    # Producer cleared the frame (mode switch); wait for
                    # the next publish rather than terminating the stream.
                    continue
                last_id = self._frame_id
                frame = self._frame
            yield frame


_camera = _CameraBroadcaster(_CAMERA_INDEX)

_LOCAL_IMAGE_PATH = Path("/tmp/hat.jpeg")


def _read_local_image() -> bytes:
    """Read the local test image (hat.jpg) from disk."""
    if not _LOCAL_IMAGE_PATH.exists():
        raise RuntimeError(f"local image not found: {_LOCAL_IMAGE_PATH}")
    return _LOCAL_IMAGE_PATH.read_bytes()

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
        try:
            frames.close()
        except ValueError:
            pass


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


# ---------------------------------------------------------------------------
# Robot joint streaming
# ---------------------------------------------------------------------------
#
# Owns a DK1Follower over serial, polls joint positions in a background
# thread, and publishes the latest snapshot via a condition variable. This
# mirrors the camera broadcaster: one owner, many subscribers, drop-latest
# semantics for slow consumers.

_LISTING_SERVICE_URL = os.environ.get("LISTING_SERVICE_URL", "http://localhost:8001")

_ROBOT_PORT = os.environ.get("ROBOT_PORT", "/dev/ttyACM1")
_ROBOT_POLL_HZ = float(os.environ.get("ROBOT_POLL_HZ", "50"))

# Temporarily disable the serial connection to the real robot. While this is
# True, the broadcaster publishes zeroed joint positions on the normal poll
# cadence so the SSE stream still works end-to-end. Flip back to False (or
# delete this constant and the guarded branch below) to re-enable hardware.
_ROBOT_MOCK = False
_MOCK_JOINT_POSITIONS: dict[str, float] = {
    "joint_1": 0.0,
    "joint_2": 0.0,
    "joint_3": 0.0,
    "joint_4": 0.0,
    "joint_5": 0.0,
    "joint_6": 0.0,
    "gripper": 0.0,
}


class _RobotBroadcaster:
    """Owns a DK1Follower and publishes the latest joint positions.

    Like :class:`_CameraBroadcaster`, has an owned mode (runs its own
    passive-read poll thread) and an external mode (someone else — the
    inference loop — is holding the serial bus and feeds us readings via
    :meth:`publish`).
    """

    def __init__(self, port: str) -> None:
        self._port = port
        self._lock = threading.Lock()
        self._condition = threading.Condition(self._lock)
        self._state: dict[str, float] | None = None
        self._state_id = 0
        self._updated_at: float = 0.0
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._shutdown = threading.Event()
        self._error: str | None = None
        self._follower = None  # lerobot DK1Follower, lazy-imported
        self._owned = True

    def start(self) -> None:
        with self._lock:
            if self._shutdown.is_set():
                return
            if not self._owned:
                return
            if self._thread and self._thread.is_alive():
                return
            self._stop.clear()
            self._error = None
            self._thread = threading.Thread(
                target=self._run, name="robot-poll", daemon=True
            )
            self._thread.start()

    def stop(self) -> None:
        self._shutdown.set()
        self._stop.set()
        with self._condition:
            self._condition.notify_all()
        thread = self._thread
        if thread:
            thread.join(timeout=2.0)
        self._thread = None
        follower = self._follower
        self._follower = None
        if follower is not None:
            try:
                if follower.is_connected:
                    follower.disconnect()
            except Exception:  # noqa: BLE001 — best effort teardown
                logger.warning("error disconnecting robot follower")

    def set_owned_mode(self, owned: bool) -> None:
        """Switch between owned poll mode and externally-published mode.

        Flipping to external tears down the poll thread and releases the
        serial bus. Flipping back lazy-restarts the poll thread on the next
        subscriber.
        """
        with self._lock:
            if self._owned == owned:
                return
            self._owned = owned
            if not owned:
                self._state = None
                self._error = None
        if not owned:
            # Stop the poll thread, but leave `_shutdown` clear so
            # subscribers stay parked on the condition variable.
            self._stop.set()
            thread = self._thread
            if thread:
                thread.join(timeout=2.0)
            self._thread = None
            follower = self._follower
            self._follower = None
            if follower is not None:
                try:
                    if follower.is_connected:
                        follower.disconnect()
                except Exception:  # noqa: BLE001
                    logger.warning("error disconnecting robot follower")

    def publish(self, positions: dict[str, float]) -> None:
        """Push a joint-position dict from an external producer."""
        with self._condition:
            self._state = dict(positions)
            self._state_id += 1
            self._updated_at = time.time()
            self._error = None
            self._condition.notify_all()

    def _connect_follower(self):
        # Lazy import so the API still boots even if lerobot isn't installed
        # yet (e.g. fresh checkout without `uv sync`).
        import serial  # type: ignore[import-not-found]

        from lerobot_robot_trlc_dk1.follower import DK1Follower, DK1FollowerConfig
        from lerobot_robot_trlc_dk1.motors.DM_Control_Python.DM_CAN import MotorControl

        config = DK1FollowerConfig(port=self._port)
        follower = DK1Follower(config)

        # Read-only connect: open the serial bus and register the motors in
        # the MotorControl lookup map, but skip DK1Follower.connect() /
        # configure() entirely. configure() enables every motor, switches
        # them into POS_VEL, and actively drives the gripper until torque
        # clamps — none of which should happen when we just want to stream
        # joint readings. addMotor() is a pure-Python dict update, so this
        # never commands the hardware.
        follower.serial_device = serial.Serial(self._port, 921600, timeout=0.5)
        # Give the USB/serial converter a moment to settle, matching the
        # delay in DK1Follower.connect().
        time.sleep(0.5)
        follower.control = MotorControl(follower.serial_device)
        for motor in follower.motors.values():
            follower.control.addMotor(motor)
        follower.bus_connected = True

        return follower

    def _run(self) -> None:
        if not _ROBOT_MOCK:
            try:
                self._follower = self._connect_follower()
            except Exception as exc:  # noqa: BLE001 — surface connect errors to clients
                logger.warning("robot follower connect failed: %s", exc)
                with self._condition:
                    self._error = f"robot connect failed: {exc}"
                    self._condition.notify_all()
                return

        period = 1.0 / max(_ROBOT_POLL_HZ, 1.0)
        try:
            while not self._stop.is_set():
                loop_start = time.perf_counter()

                if _ROBOT_MOCK:
                    positions = dict(_MOCK_JOINT_POSITIONS)
                else:
                    try:
                        obs = self._follower.get_observation()
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("robot get_observation failed: %s", exc)
                        with self._condition:
                            self._error = f"robot read failed: {exc}"
                            self._condition.notify_all()
                        return

                    # Only forward scalar joint readings — skip any camera frames
                    # that a future config might attach to the observation dict.
                    positions = {
                        key.removesuffix(".pos"): float(val)
                        for key, val in obs.items()
                        if key.endswith(".pos")
                    }

                with self._condition:
                    self._state = positions
                    self._state_id += 1
                    self._updated_at = time.time()
                    self._condition.notify_all()

                elapsed = time.perf_counter() - loop_start
                remaining = period - elapsed
                if remaining > 0:
                    self._stop.wait(timeout=remaining)
        finally:
            follower = self._follower
            self._follower = None
            if follower is not None:
                try:
                    if follower.is_connected:
                        follower.disconnect()
                except Exception:  # noqa: BLE001
                    logger.warning("error disconnecting robot follower")
            with self._condition:
                self._condition.notify_all()

    def snapshot(self, timeout: float = 3.0) -> dict:
        self.start()
        deadline = time.monotonic() + timeout
        with self._condition:
            while self._state is None:
                if self._shutdown.is_set():
                    raise RuntimeError("robot broadcaster shut down")
                if self._error:
                    raise RuntimeError(self._error)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("no robot state available")
                self._condition.wait(timeout=remaining)
            return {
                "positions": dict(self._state),
                "updated_at": self._updated_at,
                "id": self._state_id,
            }

    def updates(self):
        """Yield (state_id, positions, updated_at) tuples as new readings arrive."""
        self.start()
        last_id = 0
        while True:
            with self._condition:
                while (
                    self._state_id == last_id
                    and not self._shutdown.is_set()
                ):
                    if self._error:
                        raise RuntimeError(self._error)
                    self._condition.wait(timeout=1.0)
                if self._shutdown.is_set():
                    return
                if self._state is None:
                    # Mode switch cleared state — wait for a new publisher.
                    continue
                last_id = self._state_id
                state = dict(self._state)
                updated_at = self._updated_at
            yield last_id, state, updated_at


_robot = _RobotBroadcaster(_ROBOT_PORT)


@app.get("/robot/joints")
async def robot_joints_snapshot():
    """Single joint-position snapshot."""
    try:
        state = await asyncio.to_thread(_robot.snapshot)
    except TimeoutError as exc:
        raise HTTPException(status_code=504, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return state


async def _robot_sse_generator():
    """Server-sent events stream of joint positions."""
    updates = _robot.updates()
    try:
        # Emit a comment line immediately so proxies flush headers and the
        # browser's EventSource transitions to OPEN without waiting on the
        # first real reading (which can take a second while the follower
        # runs its gripper calibration on connect).
        yield b": connected\n\n"
        while True:
            try:
                item = await asyncio.to_thread(next, updates, None)
            except RuntimeError as exc:
                # Surface connect/read errors to the client, then close.
                payload = json.dumps({"error": str(exc)}).encode()
                yield b"event: error\ndata: " + payload + b"\n\n"
                return
            if item is None:
                return
            state_id, positions, updated_at = item
            payload = json.dumps(
                {"id": state_id, "updated_at": updated_at, "positions": positions}
            ).encode()
            yield b"data: " + payload + b"\n\n"
    finally:
        # When the SSE client disconnects, Starlette cancels us while we may
        # be blocked inside ``asyncio.to_thread(next, updates, ...)``.
        # Calling ``updates.close()`` at that point raises
        # ``ValueError: generator already executing``.  Swallow the error —
        # the generator will be collected, and the broadcaster's condition-
        # variable wait will time out and notice ``_shutdown`` on the next
        # cycle if the server is shutting down.
        try:
            updates.close()
        except ValueError:
            pass


@app.get("/robot/joints/stream")
async def robot_joints_stream():
    """Live SSE stream of joint positions.

    Consume via `new EventSource("…/robot/joints/stream")` in the browser.
    Each event carries a JSON payload `{id, updated_at, positions: {joint_1: ...}}`.
    """
    return StreamingResponse(
        _robot_sse_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "X-Accel-Buffering": "no",
        },
    )


# ---------------------------------------------------------------------------
# VLA inference (Pi0 / Pi0.5 — Qualia)
# ---------------------------------------------------------------------------
#
# Self-contained Pi0/Pi0.5 inference loop. Three threads per run:
#
#   1. _InferenceObservationPrefetcher — tight-loops `robot.get_observation()`
#      and also re-broadcasts the latest joint state + head frame into
#      `_robot` / `_camera` so the existing SSE/MJPEG endpoints keep
#      streaming while the inference loop owns the hardware.
#   2. _action_worker — pulls latest obs, runs `policy.predict_action_chunk`,
#      merges the chunk into the RTC `ActionQueue` using `LatencyTracker` for
#      adaptive `inference_delay`.
#   3. _actor_worker — pops actions at `action_fps`, applies jump-detect
#      anchoring + Butterworth smoothing, sends to the motors (or skips the
#      send in dry-run mode).

# INFER_MODEL_VARIANT selects between the two available models:
#   "wrist"  → Johbsn/pi0-total-wrist-only2-e30f9f39  (wrist camera only)
#   "both"   → qualia-robotics/pi0-total-both-cams2-f73ff280  (head + wrist)
_INFER_MODEL_VARIANT = os.environ.get("INFER_MODEL_VARIANT", "both")

_INFER_MODEL_REGISTRY: dict[str, dict] = {
    "wrist": {
        "model": "Johbsn/pi0-total-wrist-only2-e30f9f39",
        "wrist_only": True,
    },
    "both": {
        "model": "qualia-robotics/pi0-total-both-cams2-f73ff280",
        "wrist_only": False,
    },
}

if _INFER_MODEL_VARIANT not in _INFER_MODEL_REGISTRY:
    raise ValueError(
        f"INFER_MODEL_VARIANT={_INFER_MODEL_VARIANT!r} not recognised; "
        f"choose from {list(_INFER_MODEL_REGISTRY)}"
    )

_INFER_ACTIVE = _INFER_MODEL_REGISTRY[_INFER_MODEL_VARIANT]
_INFER_DEFAULT_MODEL = os.environ.get("INFER_DEFAULT_MODEL", _INFER_ACTIVE["model"])
_INFER_DEFAULT_WRIST_ONLY = _INFER_ACTIVE["wrist_only"]

_INFER_DEFAULT_TASK = os.environ.get(
    "INFER_DEFAULT_TASK", "move_object_via_center"
)
_INFER_DEVICE = os.environ.get("INFER_DEVICE", "cuda")
# The `lerobot-record` command the user trains with labels head=/dev/video2 and
# wrist=/dev/video0, but the user flagged those labels as physically swapped.
# We store the *corrected* mapping here: our `head` is the physical head cam
# (/dev/video0, 25fps) and our `wrist` is the physical wrist cam (/dev/video2,
# 30fps). Model features still get keyed by "head"/"wrist" so training and
# inference line up.
_INFER_HEAD_CAMERA = os.environ.get("INFER_HEAD_CAMERA", "/dev/video0")
_INFER_WRIST_CAMERA = os.environ.get("INFER_WRIST_CAMERA", "/dev/video2")
_INFER_CAMERA_WIDTH = int(os.environ.get("INFER_CAMERA_WIDTH", "640"))
_INFER_CAMERA_HEIGHT = int(os.environ.get("INFER_CAMERA_HEIGHT", "480"))
_INFER_HEAD_CAMERA_FPS = int(os.environ.get("INFER_HEAD_CAMERA_FPS", "25"))
_INFER_WRIST_CAMERA_FPS = int(os.environ.get("INFER_WRIST_CAMERA_FPS", "30"))

_INFER_JOINT_NAMES = [
    "joint_1",
    "joint_2",
    "joint_3",
    "joint_4",
    "joint_5",
    "joint_6",
    "gripper",
]


class InferStartRequest(BaseModel):
    """Body for POST /robot/infer/start."""

    model: str = Field(default=_INFER_DEFAULT_MODEL)
    task: str = Field(default=_INFER_DEFAULT_TASK)
    duration: float | None = Field(
        default=None, description="Seconds to run; null = until stop"
    )
    dry_run: bool = Field(default=False)
    device: str = Field(default=_INFER_DEVICE)
    absolute: bool = Field(
        default=True,
        description="Force-absolute actions (skip relative→absolute conversion)",
    )
    wrist_only: bool = Field(
        default=_INFER_DEFAULT_WRIST_ONLY,
        description="Only use the wrist camera (skip head camera). Must match the model's training config.",
    )

    # Behavior knobs. action_fps=25 and velocity_scaling=1.0 match the
    # `lerobot-record --dataset.fps=25 --robot.joint_velocity_scaling=1`
    # command the user captures training data with, so the model's action
    # cadence at inference lines up with what it saw during training.
    action_fps: float = Field(default=25.0, gt=0)
    velocity_scaling: float = Field(default=1.0, gt=0)
    max_gripper_torque: float = Field(default=1.0, gt=0)
    num_inference_steps: int = Field(default=10, gt=0)
    rtc_execution_horizon: int = Field(default=10, gt=0)
    rtc_guidance_weight: float = Field(default=10.0, ge=0)
    rtc_prefix_schedule: str = Field(default="EXP")
    inference_delay: int = Field(default=15, ge=0)
    action_queue_threshold: int = Field(default=50, ge=0)
    filter_cutoff: float = Field(default=5.0, ge=0)
    anchor_steps: int = Field(default=10, ge=0)
    jump_threshold: float = Field(default=0.15, ge=0)


class _InferenceStats:
    """Thread-safe counters mirroring the reference script's InferenceStats."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._chunks = 0
        self._actions = 0
        self._discarded = 0
        self._anchors = 0
        self._latencies: list[float] = []

    def add_chunk_latency(self, lat: float) -> None:
        with self._lock:
            self._chunks += 1
            self._latencies.append(lat)

    def increment_actions(self) -> None:
        with self._lock:
            self._actions += 1

    def add_discarded_chunk(self) -> None:
        with self._lock:
            self._discarded += 1

    def add_anchor_event(self) -> None:
        with self._lock:
            self._anchors += 1

    def summary(self) -> dict[str, Any]:
        with self._lock:
            avg = (
                sum(self._latencies) / len(self._latencies)
                if self._latencies
                else 0.0
            )
            return {
                "chunks": self._chunks,
                "actions": self._actions,
                "discarded_chunks": self._discarded,
                "anchor_events": self._anchors,
                "avg_latency": avg,
                "max_latency": max(self._latencies) if self._latencies else 0.0,
            }


class _ButterworthSmoother:
    """Low-pass filter on the 7-dim action vector."""

    def __init__(self, cutoff_hz: float, fs: float, order: int = 2, num_joints: int = 7) -> None:
        from scipy.signal import butter, sosfilt_zi  # local import keeps startup cheap

        self.enabled = 0 < cutoff_hz < fs / 2
        if self.enabled:
            self._sos = butter(order, cutoff_hz, btype="low", fs=fs, output="sos")
            self._zi = [sosfilt_zi(self._sos) for _ in range(num_joints)]

    def filter(self, action):  # type: ignore[no-untyped-def]
        import numpy as np
        import torch
        from scipy.signal import sosfilt

        if not self.enabled:
            return action
        arr = action.numpy()
        out = np.zeros_like(arr)
        for j in range(len(arr)):
            filtered, self._zi[j] = sosfilt(self._sos, [arr[j]], zi=self._zi[j])
            out[j] = filtered[0]
        return torch.from_numpy(out).float()


def _load_policy(
    model_path: str,
    device: str,
    rtc_config,  # type: ignore[no-untyped-def]
    num_inference_steps: int,
    force_absolute: bool,
):
    """Load a Pi0 or Pi0.5 policy, auto-detecting the type from config.

    Downloads the checkpoint from HuggingFace Hub (or uses a local dir),
    reads the ``"type"`` field in ``config.json`` to pick the right policy
    class, patches away relative-action config fields that our lerobot
    version doesn't know about, and returns the policy ready for inference.
    """
    import json as _json
    import shutil
    import tempfile

    import lerobot.policies.pi0  # noqa: F401 — register pi0
    import lerobot.policies.pi05  # noqa: F401 — register pi05
    from huggingface_hub import snapshot_download
    from lerobot.configs.policies import PreTrainedConfig
    from lerobot.policies.pi0.modeling_pi0 import PI0Policy
    from lerobot.policies.pi05.modeling_pi05 import PI05Policy

    logger.info("Loading policy %s on %s", model_path, device)
    t0 = time.time()

    model_dir = model_path if os.path.isdir(model_path) else snapshot_download(model_path)
    config_path = os.path.join(model_dir, "config.json")
    with open(config_path) as f:
        cfg_dict = _json.load(f)

    # Auto-detect pi0 vs pi05 from the config's "type" field.
    policy_type = cfg_dict.get("type", "pi05")
    PolicyClass = PI0Policy if policy_type == "pi0" else PI05Policy
    logger.info("Detected policy type: %s", policy_type)

    has_relative_fields = "use_relative_actions" in cfg_dict
    is_relative = cfg_dict.get("use_relative_actions", False) and not force_absolute

    if has_relative_fields:
        cfg_dict.pop("use_relative_actions", None)
        cfg_dict.pop("relative_exclude_joints", None)
        cfg_dict.pop("action_feature_names", None)

        tmpdir = tempfile.mkdtemp(prefix="pi0_patched_")
        for fn in os.listdir(model_dir):
            src = os.path.join(model_dir, fn)
            dst = os.path.join(tmpdir, fn)
            if os.path.isfile(src):
                try:
                    os.symlink(src, dst)
                except OSError:
                    shutil.copy2(src, dst)
        # Overwrite the symlinked config with the patched version.
        patched_cfg = os.path.join(tmpdir, "config.json")
        try:
            os.remove(patched_cfg)
        except FileNotFoundError:
            pass
        with open(patched_cfg, "w") as f:
            _json.dump(cfg_dict, f, indent=4)
        load_path = tmpdir
    else:
        load_path = model_dir

    config = PreTrainedConfig.from_pretrained(load_path, local_files_only=True)
    config.device = device

    policy = PolicyClass.from_pretrained(
        load_path, config=config, local_files_only=True, strict=False
    )
    policy.config.num_inference_steps = num_inference_steps
    # Always apply the caller's RTC config so both pi0 and pi0.5 models
    # run with RTC enabled.
    if rtc_config is not None:
        policy.config.rtc_config = rtc_config
    policy.init_rtc_processor()
    policy = policy.to(device)
    policy.eval()

    load_time = time.time() - t0
    logger.info(
        "%s loaded in %.1fs (%s, relative=%s)",
        policy_type,
        load_time,
        next(policy.parameters()).dtype,
        is_relative,
    )
    return policy, config, load_path, is_relative


class _InferenceManager:
    """Owns an active Pi0/Pi0.5 run: hardware, threads, stats, lifecycle."""

    def __init__(self, arm_port: str) -> None:
        self._arm_port = arm_port
        self._lock = threading.Lock()
        # Serializes stop() so a user-initiated stop and the async reaper
        # don't race. Any second caller waits for the first to finish and
        # then short-circuits because `_active` is already False.
        self._stop_lock = threading.Lock()
        self._shutdown_event: Event | None = None
        self._threads: list[Thread] = []
        self._raw_robot: Any = None
        self._stats: _InferenceStats | None = None
        self._status: str = "idle"  # idle | loading | running | error | stopping
        self._status_message: str | None = None
        self._request: InferStartRequest | None = None
        self._started_at: float | None = None
        self._final_stats: dict[str, Any] | None = None
        self._active = False

        # Cached policy from warmup() — avoids re-loading on every task.
        self._cached_policy: Any | None = None
        self._cached_policy_cfg: Any | None = None
        self._cached_model_dir: str | None = None
        self._cached_is_relative: bool = False
        self._cached_model_name: str | None = None

    def warmup(self, model: str = _INFER_DEFAULT_MODEL, device: str = _INFER_DEVICE) -> None:
        """Pre-load the policy model so subsequent start() calls are instant.

        Safe to call from the FastAPI lifespan (runs in a thread). Downloads
        the model weights and moves them to the GPU once. The cached policy
        is reused in _run() when the requested model matches.
        """
        from lerobot.configs.types import RTCAttentionSchedule
        from lerobot.policies.rtc.configuration_rtc import RTCConfig

        logger.info("warmup: pre-loading model %s on %s", model, device)
        t0 = time.time()

        default_rtc = RTCConfig(
            enabled=True,
            execution_horizon=10,
            max_guidance_weight=10.0,
            prefix_attention_schedule=RTCAttentionSchedule.EXP,
        )

        policy, cfg, model_dir, is_relative = _load_policy(
            model, device, default_rtc, num_inference_steps=10,
            force_absolute=True,
        )
        self._cached_policy = policy
        self._cached_policy_cfg = cfg
        self._cached_model_dir = model_dir
        self._cached_is_relative = is_relative
        self._cached_model_name = model
        logger.info("warmup: model ready in %.1fs", time.time() - t0)

    # ---- public API -------------------------------------------------------

    def status(self) -> dict[str, Any]:
        with self._lock:
            elapsed = (
                time.time() - self._started_at
                if self._started_at is not None and self._active
                else 0.0
            )
            stats = (
                self._stats.summary()
                if self._stats is not None
                else self._final_stats
            )
            return {
                "status": self._status,
                "message": self._status_message,
                "model": self._request.model if self._request else None,
                "task": self._request.task if self._request else None,
                "dry_run": self._request.dry_run if self._request else None,
                "started_at": self._started_at,
                "elapsed": elapsed,
                "stats": stats,
            }

    def start(self, request: InferStartRequest) -> dict[str, Any]:
        with self._lock:
            if self._active or self._status in ("loading", "running", "stopping"):
                raise HTTPException(
                    status_code=409, detail="inference already running"
                )
            self._status = "loading"
            self._status_message = None
            self._request = request
            self._stats = _InferenceStats()
            self._final_stats = None
            self._shutdown_event = Event()
            self._started_at = time.time()
            self._active = True

        # Hand off hardware ownership before loading the model so the
        # existing broadcasters release /dev/video* and the serial bus.
        _camera.set_owned_mode(False)
        _robot.set_owned_mode(False)

        # Spin up a worker thread that does the slow initialization
        # (model load + robot connect) and then launches the three hot
        # threads. Returning fast lets the HTTP handler ack immediately.
        runner = Thread(
            target=self._run, name="infer-runner", args=(request,), daemon=True
        )
        runner.start()
        return self.status()

    def stop(self) -> dict[str, Any]:
        # Serialized so a user-stop and the duration-monitor reaper can't
        # both race through the teardown.
        with self._stop_lock:
            with self._lock:
                if not self._active and self._status == "idle":
                    return self.status()
                event = self._shutdown_event
                self._status = "stopping"
                threads = list(self._threads)
            if event is not None:
                event.set()
            # Wait for threads to exit. Hold no lock while joining and
            # skip the current thread to avoid "cannot join current thread".
            current = threading.current_thread()
            for t in threads:
                if t is current:
                    continue
                try:
                    t.join(timeout=3.0)
                except Exception:  # noqa: BLE001
                    logger.exception("error joining inference thread %s", t.name)
            self._teardown_hardware()
            with self._lock:
                self._final_stats = (
                    self._stats.summary() if self._stats else None
                )
                self._stats = None
                self._threads = []
                self._shutdown_event = None
                self._raw_robot = None
                self._active = False
                if self._status != "error":
                    self._status = "idle"
                self._started_at = None
            # Restore the broadcasters.
            _camera.set_owned_mode(True)
            _robot.set_owned_mode(True)
            return self.status()

    # ---- internal ---------------------------------------------------------

    def _teardown_hardware(self) -> None:
        raw = self._raw_robot
        if raw is None:
            return
        try:
            raw.disconnect()
            logger.info("inference robot disconnected (motors disabled)")
        except Exception:  # noqa: BLE001
            logger.exception("error disconnecting inference robot")

    def _set_error(self, msg: str) -> None:
        logger.error("inference error: %s", msg)
        with self._lock:
            self._status = "error"
            self._status_message = msg

    def _fire_async_stop(self) -> None:
        """Kick off :meth:`stop` from a short-lived thread.

        Called from the duration monitor or from worker error paths, where
        we can't invoke :meth:`stop` directly because it would try to join
        the current thread. The spawned thread isn't tracked in
        ``self._threads``, so its call to :meth:`stop` can join everything
        cleanly.
        """
        Thread(target=self._safe_stop, name="infer-reaper", daemon=True).start()

    def _safe_stop(self) -> None:
        try:
            self.stop()
        except Exception:  # noqa: BLE001
            logger.exception("inference safe-stop failed")

    def _run(self, request: InferStartRequest) -> None:
        """Worker: load model, connect robot, spawn the three hot threads."""
        try:
            import torch  # noqa: F401 — ensure torch is importable early

            from lerobot.cameras.opencv.configuration_opencv import OpenCVCameraConfig
            from lerobot.configs.types import RTCAttentionSchedule
            from lerobot.policies.rtc.action_queue import ActionQueue
            from lerobot.policies.rtc.configuration_rtc import RTCConfig
            from lerobot_robot_trlc_dk1.follower import (
                DK1Follower,
                DK1FollowerConfig,
            )

            # Build the RTC config from the request. After loading the
            # model we check whether the checkpoint actually uses RTC; if
            # it doesn't (rtc_config=null in its config.json), we pass
            # None to _load_policy so the model keeps its native setting,
            # and create a plain RTCConfig(enabled=False) for the
            # ActionQueue (which then falls back to simple append mode).
            try:
                schedule = RTCAttentionSchedule[request.rtc_prefix_schedule]
            except KeyError as exc:
                raise ValueError(
                    f"unknown rtc_prefix_schedule {request.rtc_prefix_schedule!r}"
                ) from exc

            requested_rtc = RTCConfig(
                enabled=True,
                execution_horizon=request.rtc_execution_horizon,
                max_guidance_weight=request.rtc_guidance_weight,
                prefix_attention_schedule=schedule,
            )

            # Reuse the cached policy from warmup() when the model matches.
            if (
                self._cached_policy is not None
                and self._cached_model_name == request.model
            ):
                logger.info("using cached policy for %s (skipping load)", request.model)
                policy = self._cached_policy
                policy_cfg = self._cached_policy_cfg
                model_dir = self._cached_model_dir
                is_relative = self._cached_is_relative
                # Apply request-specific overrides on the cached policy.
                policy.config.num_inference_steps = request.num_inference_steps
                if requested_rtc is not None:
                    policy.config.rtc_config = requested_rtc
                policy.init_rtc_processor()
            else:
                policy, policy_cfg, model_dir, is_relative = _load_policy(
                    request.model,
                    request.device,
                    requested_rtc,
                    request.num_inference_steps,
                    force_absolute=request.absolute,
                )

            # RTC is always enabled — use the config we just set on the policy.
            active_rtc = policy.config.rtc_config or requested_rtc

            # Camera configs that lerobot's DK1Follower will open.
            # When wrist_only is set, skip the head camera entirely so we
            # don't open a device the model was never trained with.
            camera_configs: dict[str, OpenCVCameraConfig] = {
                "wrist": OpenCVCameraConfig(
                    fps=_INFER_WRIST_CAMERA_FPS,
                    width=_INFER_CAMERA_WIDTH,
                    height=_INFER_CAMERA_HEIGHT,
                    index_or_path=_INFER_WRIST_CAMERA,
                    rotation=0,
                    fourcc="MJPG",
                ),
            }
            if not request.wrist_only:
                camera_configs["head"] = OpenCVCameraConfig(
                    fps=_INFER_HEAD_CAMERA_FPS,
                    width=_INFER_CAMERA_WIDTH,
                    height=_INFER_CAMERA_HEIGHT,
                    index_or_path=_INFER_HEAD_CAMERA,
                    rotation=0,
                    fourcc="MJPG",
                )

            robot_config = DK1FollowerConfig(
                port=self._arm_port,
                disable_torque_on_disconnect=True,
                joint_velocity_scaling=request.velocity_scaling,
                max_gripper_torque=request.max_gripper_torque,
                cameras=camera_configs,
            )
            raw_robot = DK1Follower(robot_config)
            raw_robot.connect()
            self._raw_robot = raw_robot
            logger.info("inference robot connected (full configure path)")

            shutdown_event = self._shutdown_event
            assert shutdown_event is not None
            stats = self._stats
            assert stats is not None

            wrapper = _InferenceSingleArmWrapper(raw_robot)
            prefetcher = _InferenceObservationPrefetcher(
                wrapper, shutdown_event, publish_joints=True
            )
            prefetcher.start()

            action_queue = ActionQueue(active_rtc)

            action_t = Thread(
                target=self._action_worker,
                name="infer-action",
                args=(
                    policy,
                    policy_cfg,
                    model_dir,
                    action_queue,
                    shutdown_event,
                    request,
                    stats,
                    prefetcher,
                    is_relative,
                ),
                daemon=True,
            )
            actor_t = Thread(
                target=self._actor_worker,
                name="infer-actor",
                args=(wrapper, action_queue, shutdown_event, request, stats),
                daemon=True,
            )
            monitor_t = Thread(
                target=self._monitor_worker,
                name="infer-monitor",
                args=(shutdown_event, request),
                daemon=True,
            )

            with self._lock:
                self._threads = [action_t, actor_t, monitor_t, prefetcher.thread()]
                self._status = "running"

            action_t.start()
            actor_t.start()
            monitor_t.start()
            logger.info("inference threads started (dry_run=%s)", request.dry_run)
        except Exception as exc:  # noqa: BLE001
            logger.exception("inference startup failed")
            self._set_error(f"startup failed: {exc}")
            if self._shutdown_event is not None:
                self._shutdown_event.set()
            self._teardown_hardware()
            with self._lock:
                self._raw_robot = None
                self._active = False
                self._threads = []
            _camera.set_owned_mode(True)
            _robot.set_owned_mode(True)

    # ----- thread bodies ---------------------------------------------------

    def _monitor_worker(self, shutdown_event: Event, request: InferStartRequest) -> None:
        """Trip the shutdown event once `duration` has elapsed (or on crash).

        Either way (timeout or a worker flipping the event early), we fire
        the async reaper so the hardware gets released and status flips
        back to ``idle``.
        """
        if request.duration is not None and request.duration > 0:
            shutdown_event.wait(timeout=request.duration)
        else:
            # No duration: just sit on the event and reap when it fires.
            shutdown_event.wait()

        if not shutdown_event.is_set():
            logger.info("inference duration reached (%ss)", request.duration)
            shutdown_event.set()
        self._fire_async_stop()

    def _action_worker(
        self,
        policy,  # type: ignore[no-untyped-def]
        policy_cfg,
        model_dir: str,
        action_queue,
        shutdown_event: Event,
        request: InferStartRequest,
        stats: _InferenceStats,
        prefetcher: "_InferenceObservationPrefetcher",
        is_relative: bool,
    ) -> None:
        try:
            import numpy as np
            import torch

            from lerobot.policies.factory import make_pre_post_processors
            from lerobot.policies.rtc.latency_tracker import LatencyTracker

            latency = LatencyTracker()
            time_per_step = 1.0 / request.action_fps

            policy_device = policy.config.device
            preprocessor, postprocessor = make_pre_post_processors(
                policy_cfg=policy_cfg,
                pretrained_path=model_dir,
                dataset_stats=None,
                preprocessor_overrides={"device_processor": {"device": policy_device}},
            )

            chunk_count = 0

            while not shutdown_event.is_set():
                if action_queue.qsize() > request.action_queue_threshold:
                    time.sleep(0.01)
                    continue

                current_time = time.perf_counter()
                action_index_before = action_queue.get_action_index()
                prev_actions = action_queue.get_left_over()

                inference_latency = latency.max()
                inference_delay = (
                    math.ceil(inference_latency / time_per_step)
                    if inference_latency > 0
                    else request.inference_delay
                )

                obs, current_state = prefetcher.get()
                if obs is None:
                    continue

                # Build the model observation dict from the raw observation.
                obs_for_model: dict[str, Any] = {}
                state_vals: list[float] = []
                for jname in _INFER_JOINT_NAMES:
                    key = f"{jname}.pos"
                    val = obs.get(key, 0.0)
                    if isinstance(val, np.ndarray):
                        val = float(val)
                    state_vals.append(float(val))
                obs_for_model["observation.state"] = (
                    torch.tensor(state_vals, dtype=torch.float32)
                    .unsqueeze(0)
                    .to(policy_device)
                )

                active_cams = ("wrist",) if request.wrist_only else ("head", "wrist")
                for cam in active_cams:
                    if cam not in obs:
                        continue
                    img = obs[cam]
                    if isinstance(img, np.ndarray):
                        img = torch.from_numpy(img)
                    img = img.float() / 255.0
                    if img.dim() == 3 and img.shape[-1] == 3:
                        img = img.permute(2, 0, 1).contiguous()
                    obs_for_model[f"observation.images.{cam}"] = img.unsqueeze(0).to(
                        policy_device
                    )

                obs_for_model["task"] = [request.task]
                obs_for_model["robot_type"] = "single_arm"

                preprocessed = preprocessor(obs_for_model)
                actions = policy.predict_action_chunk(
                    preprocessed,
                    inference_delay=inference_delay,
                    prev_chunk_left_over=prev_actions,
                )

                original_actions = actions.squeeze(0).clone()
                postprocessed = postprocessor(actions).squeeze(0)

                if is_relative:
                    state_broadcast = current_state.unsqueeze(0).expand_as(postprocessed)
                    postprocessed = postprocessed + state_broadcast.to(
                        postprocessed.device
                    )

                new_latency = time.perf_counter() - current_time
                new_delay = math.ceil(new_latency / time_per_step)
                latency.add(new_latency)
                stats.add_chunk_latency(new_latency)

                pre_merge = action_queue.qsize()
                action_queue.merge(
                    original_actions, postprocessed, new_delay, action_index_before
                )
                post_merge = action_queue.qsize()

                if post_merge == 0 and pre_merge == 0:
                    stats.add_discarded_chunk()

                chunk_count += 1
        except Exception as exc:  # noqa: BLE001
            logger.exception("inference action worker crashed")
            self._set_error(f"action worker: {exc}")
            shutdown_event.set()

    def _actor_worker(
        self,
        wrapper: "_InferenceSingleArmWrapper",
        action_queue,
        shutdown_event: Event,
        request: InferStartRequest,
        stats: _InferenceStats,
    ) -> None:
        try:
            smoother = _ButterworthSmoother(
                cutoff_hz=request.filter_cutoff,
                fs=request.action_fps,
                order=2,
                num_joints=7,
            )
            action_interval = 1.0 / request.action_fps
            last_executed = None
            anchor_offset = None
            anchor_step = 0
            action_count = 0

            while not shutdown_event.is_set():
                start = time.perf_counter()
                action = action_queue.get()

                if action is not None:
                    action = action.cpu()

                    # Chunk boundary → slowly anchor to the last sent action.
                    if last_executed is not None and request.jump_threshold > 0:
                        max_jump = (action - last_executed).abs().max().item()
                        if max_jump > request.jump_threshold:
                            anchor_offset = last_executed - action
                            anchor_step = 0
                            stats.add_anchor_event()

                    if anchor_offset is not None:
                        if anchor_step < request.anchor_steps:
                            t = anchor_step / max(request.anchor_steps, 1)
                            decay = math.exp(-3.0 * t)
                            action = action + anchor_offset * decay
                            anchor_step += 1
                        else:
                            anchor_offset = None

                    action = smoother.filter(action)
                    last_executed = action.clone()

                    action_dict = {
                        f"{jname}.pos": action[i].item()
                        for i, jname in enumerate(_INFER_JOINT_NAMES)
                    }

                    if not request.dry_run:
                        wrapper.send_action(action_dict)

                    action_count += 1
                    stats.increment_actions()

                dt = time.perf_counter() - start
                sleep = action_interval - dt - 0.0005
                if sleep > 0:
                    time.sleep(sleep)
        except Exception as exc:  # noqa: BLE001
            logger.exception("inference actor worker crashed")
            self._set_error(f"actor worker: {exc}")
            shutdown_event.set()


class _InferenceSingleArmWrapper:
    """Thread-safe shim around ``DK1Follower`` for the inference pipeline.

    ``DK1Follower.get_observation()`` already returns single-arm keys
    (``joint_N.pos``, ``gripper.pos``, plus ``head``/``wrist`` camera arrays)
    and ``send_action()`` takes the same flat dict, so there's no prefix
    translation to do. The wrapper exists solely to serialize concurrent
    access from the prefetcher thread and the actor thread — the underlying
    Feetech bus isn't safe for parallel reads/writes — and to produce the
    ``(obs_dict, joint_state_tensor)`` pair the action worker expects.
    """

    def __init__(self, robot) -> None:  # type: ignore[no-untyped-def]
        import torch  # keep the import local so module import stays cheap

        self._torch = torch
        self.robot = robot
        self.lock = Lock()

    def get_observation(self) -> tuple[dict[str, Any], Any]:
        """Return a normalized (obs_dict, joint_state_tensor) pair."""
        with self.lock:
            raw_obs = self.robot.get_observation()

        obs: dict[str, Any] = {}
        for key in ("head", "wrist"):
            if key in raw_obs:
                obs[key] = raw_obs[key]

        import numpy as np

        state_vals: list[float] = []
        for jname in _INFER_JOINT_NAMES:
            val = raw_obs.get(f"{jname}.pos", 0.0)
            if isinstance(val, np.ndarray):
                val = float(val)
            fval = float(val)
            obs[f"{jname}.pos"] = fval
            state_vals.append(fval)

        state = self._torch.tensor(state_vals, dtype=self._torch.float32)
        return obs, state

    def send_action(self, action_dict: dict[str, float]) -> dict[str, Any]:
        """Send a single-arm action through the serialized bus lock."""
        with self.lock:
            return self.robot.send_action(action_dict)


class _InferenceObservationPrefetcher:
    """Captures observations in a dedicated thread.

    Functions as both an inference feeder (the action worker drains latest
    obs via :meth:`get`) and a publisher back into the existing broadcasters
    so the web UI stays live.
    """

    def __init__(
        self,
        wrapper: _InferenceSingleArmWrapper,
        shutdown_event: Event,
        publish_joints: bool = True,
    ) -> None:
        self._wrapper = wrapper
        self._shutdown = shutdown_event
        self._lock = Lock()
        self._cond = Condition(self._lock)
        self._obs: dict[str, Any] | None = None
        self._state: Any = None
        self._consumed = True
        self._publish_joints = publish_joints
        self._encode_params = [int(cv2.IMWRITE_JPEG_QUALITY), _JPEG_QUALITY]
        self._thread: Thread = Thread(
            target=self._capture_loop,
            name="infer-prefetch",
            daemon=True,
        )

    def start(self) -> None:
        self._thread.start()

    def thread(self) -> Thread:
        return self._thread

    def _capture_loop(self) -> None:
        while not self._shutdown.is_set():
            try:
                obs, state = self._wrapper.get_observation()
            except Exception as exc:  # noqa: BLE001
                logger.exception("infer prefetch failed: %s", exc)
                time.sleep(0.01)
                continue

            # Publish joints + head frame back into the existing
            # broadcasters so /robot/joints/stream and /camera/stream
            # stay live while inference runs.
            if self._publish_joints:
                try:
                    _robot.publish(
                        {
                            jname: float(obs.get(f"{jname}.pos", 0.0))
                            for jname in _INFER_JOINT_NAMES
                        }
                    )
                except Exception:  # noqa: BLE001
                    logger.exception("failed to republish joints")

            # Republish a camera frame into the MJPEG broadcaster so the
            # web UI stays live. Prefer the head cam; fall back to wrist
            # when running in wrist-only mode.
            cam_frame = obs.get("head") if obs.get("head") is not None else obs.get("wrist")
            if cam_frame is not None:
                try:
                    # lerobot's opencv camera returns BGR ndarrays.
                    ok, buffer = cv2.imencode(".jpg", cam_frame, self._encode_params)
                    if ok:
                        _camera.publish(buffer.tobytes())
                except Exception:  # noqa: BLE001
                    logger.exception("failed to republish camera frame")

            with self._cond:
                self._obs = obs
                self._state = state
                self._consumed = False
                self._cond.notify_all()
                while not self._consumed and not self._shutdown.is_set():
                    self._cond.wait(timeout=0.1)

    def get(self) -> tuple[dict[str, Any] | None, Any]:
        """Block until a fresh observation is available; returns (obs, state)."""
        with self._cond:
            while self._consumed and not self._shutdown.is_set():
                self._cond.wait(timeout=0.1)
            if self._shutdown.is_set():
                return None, None
            obs = self._obs
            state = self._state
            self._consumed = True
            self._cond.notify_all()
        return obs, state


_inference = _InferenceManager(_ROBOT_PORT)
_inference_api_lock = asyncio.Lock()


@app.post("/robot/infer/start")
async def robot_infer_start(request: InferStartRequest):
    """Kick off a Pi0/Pi0.5 inference run.

    The policy type (pi0 vs pi0.5) is auto-detected from the model's
    config.json. Both run with RTC enabled.

    Returns immediately with `status="loading"` (or `"running"` if the
    worker has already transitioned). Poll `GET /robot/infer/status` for
    progress and stats.
    """
    async with _inference_api_lock:
        return await asyncio.to_thread(_inference.start, request)


@app.post("/robot/infer/stop")
async def robot_infer_stop():
    """Stop the active inference run. Idempotent."""
    async with _inference_api_lock:
        return await asyncio.to_thread(_inference.stop)


@app.get("/robot/infer/status")
async def robot_infer_status():
    """Report on the current/last inference run."""
    return _inference.status()


@app.get("/robot/infer/models")
async def robot_infer_models():
    """List available model variants and which is active."""
    return {
        "active_variant": _INFER_MODEL_VARIANT,
        "active_model": _INFER_DEFAULT_MODEL,
        "variants": _INFER_MODEL_REGISTRY,
    }


# ---------------------------------------------------------------------------
# Task orchestration
# ---------------------------------------------------------------------------
#
# A "task" ties together the full scan pipeline:
#   1. Start the robot arm (VLA inference) to present the item
#   2. Capture a camera snapshot partway through
#   3. Upload the photo to Supabase storage (live preview for the frontend)
#   4. Forward the snapshot to the listing service for AI analysis
#
# The listing service handles the rest of the pipeline (identify → comps →
# generate listing) and updates the Supabase `scans` row at each stage.

_PHOTO_BUCKET = "scan-photos"


class TaskStartRequest(BaseModel):
    """Body for POST /task/start."""

    # Robot arm
    task: str = Field(default=_INFER_DEFAULT_TASK)
    duration: float = Field(default=10.0, gt=0, description="Seconds to run the robot arm")
    model: str = Field(default=_INFER_DEFAULT_MODEL, description="VLA model for the robot arm")
    dry_run: bool = Field(default=False)
    device: str = Field(default=_INFER_DEVICE)
    wrist_only: bool = Field(default=_INFER_DEFAULT_WRIST_ONLY)

    # Snapshot timing
    snapshot_at: float | None = Field(
        default=None,
        description="Seconds after the robot starts moving to capture the photo. Defaults to duration / 2.",
    )

    # Listing service params
    listing_model: str = Field(
        default="Qwen/Qwen3-VL-235B-A22B-Instruct",
        description="Vision model for listing generation (forwarded to listing service)",
    )
    headless: bool = Field(default=True)
    submit: bool = Field(
        default=True,
        description="Actually post to Vinted when the listing is ready",
    )
    skip_ai: bool = Field(
        default=False,
        description="Skip robot arm VLA inference – capture the image immediately and proceed to the LLM listing pipeline.",
    )
    use_local_camera: bool = Field(
        default=False,
        description="Use the local (built-in) webcam instead of the robot camera for the snapshot.",
    )


async def _run_task(scan_id: str, request: TaskStartRequest) -> None:
    """Orchestrate: robot arm → camera snapshot → listing service.

    Scheduled via BackgroundTasks so ``POST /task/start`` can return the
    ``scan_id`` as soon as the row exists. Every meaningful state change is
    persisted to the Supabase ``scans`` row so the frontend can poll for live
    progress.
    """
    url, key = _supabase_config()
    db = await acreate_client(url, key)

    try:
        if not request.skip_ai:
            infer_status = _inference.status()
            if infer_status["status"] in ("loading", "running", "stopping"):
                raise RuntimeError("Robot arm is busy")

            # 1 ── Start robot inference ──────────────────────────────────────
            infer_req = InferStartRequest(
                model=request.model,
                task=request.task,
                duration=request.duration,
                dry_run=request.dry_run,
                device=request.device,
                wrist_only=request.wrist_only,
            )
            logger.info("task %s: starting inference (model=%s)", scan_id[:8], request.model)
            await asyncio.to_thread(_inference.start, infer_req)

            # Wait for inference to transition from "loading" to "running" so
            # the snapshot timer starts *after* the robot is actually moving.
            # First run may download the model (several GB), so allow up to
            # 10 minutes.
            for i in range(6000):  # up to ~600 s (10 min)
                infer_status = _inference.status()
                if infer_status["status"] == "running":
                    logger.info("task %s: inference running", scan_id[:8])
                    break
                if infer_status["status"] in ("error", "idle"):
                    raise RuntimeError(
                        f"Inference failed to start: {infer_status.get('message', 'unknown')}"
                    )
                if i % 100 == 0 and i > 0:
                    logger.info("task %s: waiting for inference to start (%ss, status=%s)", scan_id[:8], i // 10, infer_status["status"])
                await asyncio.sleep(0.1)
            else:
                raise RuntimeError("Timed out waiting for inference to start")

            # 2 ── Wait until snapshot moment ─────────────────────────────
            snapshot_delay = (
                request.snapshot_at
                if request.snapshot_at is not None
                else request.duration / 2
            )
            logger.info("task %s: waiting %.1fs for snapshot", scan_id[:8], snapshot_delay)
            await asyncio.sleep(snapshot_delay)

            # Bail early if inference died while we were sleeping.
            infer_status = _inference.status()
            if infer_status["status"] == "error":
                raise RuntimeError(
                    f"Inference failed: {infer_status.get('message', 'unknown')}"
                )

        # 3 ── Capture camera snapshot ────────────────────────────────────
        logger.info("task %s: capturing snapshot", scan_id[:8])
        if request.use_local_camera:
            logger.info("task %s: waiting 25s for local image to be ready", scan_id[:8])
            await asyncio.sleep(25)
            frame_bytes = await asyncio.to_thread(_read_local_image)
        else:
            frame_bytes = await asyncio.to_thread(_camera.snapshot)
        logger.info("task %s: snapshot captured (%d bytes)", scan_id[:8], len(frame_bytes))

        # 4 ── Upload photo to Supabase for immediate frontend visibility ─
        logger.info("task %s: uploading photo to supabase", scan_id[:8])
        photo_object = f"scans/{scan_id}/snapshot.jpg"
        await db.storage.from_(_PHOTO_BUCKET).upload(
            path=photo_object,
            file=frame_bytes,
            file_options={"content-type": "image/jpeg"},
        )
        photo_url = await db.storage.from_(_PHOTO_BUCKET).get_public_url(photo_object)

        await (
            db.table("scans")
            .update({"status": "image_uploaded", "photos": [photo_url]})
            .eq("id", scan_id)
            .execute()
        )
        logger.info("task %s: photo uploaded, status -> image_uploaded", scan_id[:8])

        # 5 ── Forward to the listing service for AI pipeline ─────────────
        logger.info("task %s: calling listing service at %s", scan_id[:8], _LISTING_SERVICE_URL)
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(300.0)) as client:
                resp = await client.post(
                    f"{_LISTING_SERVICE_URL}/scan",
                    data={
                        "scan_id": scan_id,
                        "model": request.listing_model,
                        "headless": request.headless,
                        "submit": request.submit,
                    },
                    files={"image": ("snapshot.jpg", frame_bytes, "image/jpeg")},
                )
                resp.raise_for_status()
            logger.info("task %s: listing service accepted", scan_id[:8])
        except Exception as exc:
            logger.warning("task %s: listing service unavailable, skipping: %s", scan_id[:8], exc)

    except Exception as exc:
        logger.exception("task %s failed", scan_id[:8])
        try:
            await (
                db.table("scans")
                .update({"status": "failed", "error_message": str(exc)[:500]})
                .eq("id", scan_id)
                .execute()
            )
        except Exception:
            logger.exception("failed to mark scan %s as failed", scan_id[:8])


@app.post("/task/start", status_code=202)
async def start_task(
    request: TaskStartRequest,
    db: SupabaseDep,
    background_tasks: BackgroundTasks,
):
    """Create a new scan and kick off the full pipeline.

    1. Creates a ``scans`` row in Supabase
    2. Returns 202 with ``scan_id`` immediately (pipeline runs after the
       response is sent)
    3. Starts the robot arm (VLA inference), snapshot, upload, listing service

    If the robot arm is already busy, the scan row is marked ``failed`` with an
    error message (poll ``GET /task/{scan_id}`` or realtime).
    """
    result = await (
        db.table("scans")
        .insert({"status": "created", "model": request.listing_model})
        .execute()
    )
    scan_id = result.data[0]["id"]

    background_tasks.add_task(_run_task, scan_id, request)

    return {"scan_id": scan_id, "status": "started"}


@app.get("/task/{scan_id}")
async def get_task(scan_id: str, db: SupabaseDep):
    """Poll the current state of a task/scan."""
    result = await db.table("scans").select("*").eq("id", scan_id).execute()
    if not result.data:
        raise HTTPException(status_code=404, detail=f"Scan {scan_id} not found")
    return result.data[0]
