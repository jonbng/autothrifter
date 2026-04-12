"""Standalone FastAPI service for AI-powered Vinted listing generation.

Accepts a photo + scan_id, runs the full pipeline in the background
(image upload → search query → comp search → listing generation),
and updates the Supabase `scans` row at each stage so the frontend
can poll progress in real time.

Start with:
    uv run uvicorn listing_service:app --port 8001
"""

from __future__ import annotations

import tempfile
from pathlib import Path

from dotenv import load_dotenv
from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

from scripts.generate_listing import (
    DEFAULT_MODEL,
    VintedListing,
    _build_supabase,
    _encode_image,
    _insert_comps,
    _update_scan,
    _upload_photo,
    generate_listing,
    generate_search_query,
)
from vinted import create_vinted_post, search_vinted

load_dotenv()

app = FastAPI(title="autothrifter-listing-service")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


def _process_scan(
    scan_id: str,
    image_path: Path,
    model: str,
    headless: bool,
    submit: bool,
) -> None:
    """Run the full listing pipeline, updating the scan row at each stage.

    This runs in a background thread via FastAPI's BackgroundTasks so the
    HTTP request returns immediately.
    """
    sb = _build_supabase()

    try:
        # 1. Upload photo to storage bucket
        photo_url = _upload_photo(sb, scan_id, image_path)
        _update_scan(sb, scan_id, {"status": "image_uploaded", "photos": [photo_url]})

        # 2. Generate search query from the image
        image_data_url = _encode_image(image_path)

        query = generate_search_query(image_path, image_data_url, model)
        _update_scan(sb, scan_id, {"status": "identified", "search_query": query})

        # 3. Search Vinted for comparable listings
        _update_scan(sb, scan_id, {"status": "searching_comps"})
        comps: list[dict] = []
        try:
            comps = search_vinted(query, max_results=15, headless=headless)
        except Exception as exc:
            print(f"[warn] comp search failed, continuing without comps: {exc}")

        _insert_comps(sb, scan_id, comps)
        _update_scan(sb, scan_id, {"status": "comps_ready"})

        # 4. Generate the full listing grounded in comps
        _update_scan(sb, scan_id, {"status": "generating_listing"})
        listing = generate_listing(image_path, image_data_url, model, comps)
        _update_scan(sb, scan_id, {"status": "ready", **listing.model_dump()})

        # 5. Optionally post to Vinted
        if submit:
            _update_scan(sb, scan_id, {"status": "posting"})
            create_vinted_post(
                title=listing.title,
                description=listing.description,
                price=listing.price,
                category=listing.category,
                condition=listing.condition,
                color=listing.color,
                brand=listing.brand,
                size=listing.size,
                material=listing.material,
                package_size=listing.package_size,
                photos=[str(image_path)],
                submit=True,
                headless=headless,
            )
            _update_scan(sb, scan_id, {"status": "posted"})

    except Exception as exc:
        _update_scan(
            sb, scan_id, {"status": "failed", "error_message": str(exc)[:500]}
        )
    finally:
        # Clean up the temp file
        try:
            image_path.unlink(missing_ok=True)
        except OSError:
            pass


@app.post("/scan", status_code=202)
async def start_scan(
    background_tasks: BackgroundTasks,
    scan_id: str = Form(...),
    image: UploadFile = File(...),
    model: str = Form(DEFAULT_MODEL),
    headless: bool = Form(True),
    submit: bool = Form(False),
):
    """Accept a photo + scan_id and kick off the listing pipeline.

    The scan row must already exist in Supabase (status='created').
    Returns 202 immediately; poll the scan row for progress.
    """
    if not image.content_type or not image.content_type.startswith("image/"):
        raise HTTPException(status_code=400, detail="Upload must be an image")

    # Verify the scan row exists
    sb = _build_supabase()
    result = sb.table("scans").select("id, status").eq("id", scan_id).execute()
    if not result.data:
        raise HTTPException(status_code=404, detail=f"Scan {scan_id} not found")

    # Persist the upload to a temp file so the background worker can read it
    # after the request body is gone.
    suffix = Path(image.filename or "photo.jpg").suffix or ".jpg"
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
    tmp.write(await image.read())
    tmp.close()

    _update_scan(sb, scan_id, {"status": "created", "model": model})

    background_tasks.add_task(
        _process_scan,
        scan_id=scan_id,
        image_path=Path(tmp.name),
        model=model,
        headless=headless,
        submit=submit,
    )

    return {"scan_id": scan_id, "status": "processing"}


@app.get("/scan/{scan_id}")
async def get_scan(scan_id: str):
    """Poll the current state of a scan."""
    sb = _build_supabase()
    result = sb.table("scans").select("*").eq("id", scan_id).execute()
    if not result.data:
        raise HTTPException(status_code=404, detail=f"Scan {scan_id} not found")
    return result.data[0]


@app.get("/health")
def health():
    return {"status": "ok"}
