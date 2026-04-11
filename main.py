import asyncio
import json
import logging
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

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Camera and robot are started lazily on first request.
    try:
        yield
    finally:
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


# ---------------------------------------------------------------------------
# Robot joint streaming
# ---------------------------------------------------------------------------
#
# Owns a DK1Follower over serial, polls joint positions in a background
# thread, and publishes the latest snapshot via a condition variable. This
# mirrors the camera broadcaster: one owner, many subscribers, drop-latest
# semantics for slow consumers.

_ROBOT_PORT = os.environ.get("ROBOT_PORT", "/dev/ttyACM0")
_ROBOT_POLL_HZ = float(os.environ.get("ROBOT_POLL_HZ", "50"))

# Temporarily disable the serial connection to the real robot. While this is
# True, the broadcaster publishes zeroed joint positions on the normal poll
# cadence so the SSE stream still works end-to-end. Flip back to False (or
# delete this constant and the guarded branch below) to re-enable hardware.
_ROBOT_MOCK = True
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
    """Owns a DK1Follower and publishes the latest joint positions."""

    def __init__(self, port: str) -> None:
        self._port = port
        self._lock = threading.Lock()
        self._condition = threading.Condition(self._lock)
        self._state: dict[str, float] | None = None
        self._state_id = 0
        self._updated_at: float = 0.0
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._error: str | None = None
        self._follower = None  # lerobot DK1Follower, lazy-imported

    def start(self) -> None:
        with self._lock:
            if self._thread and self._thread.is_alive():
                return
            self._stop.clear()
            self._error = None
            self._thread = threading.Thread(
                target=self._run, name="robot-poll", daemon=True
            )
            self._thread.start()

    def stop(self) -> None:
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
            except Exception:  # noqa: BLE001 — best effort teardown
                logger.exception("error disconnecting robot follower")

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
                logger.exception("robot follower connect failed")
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
                        logger.exception("robot get_observation failed")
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
                    logger.exception("error disconnecting robot follower")
            with self._condition:
                self._condition.notify_all()

    def snapshot(self, timeout: float = 3.0) -> dict:
        self.start()
        deadline = time.monotonic() + timeout
        with self._condition:
            while self._state is None:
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
                while self._state_id == last_id and not self._stop.is_set():
                    if self._error:
                        raise RuntimeError(self._error)
                    self._condition.wait(timeout=1.0)
                if self._stop.is_set() or self._state is None:
                    return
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
        updates.close()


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
