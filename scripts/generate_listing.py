"""Generate a Vinted listing from an item photo.

Outputs a JSON object whose fields exactly match the keyword arguments of
`vinted.create_vinted_post` (minus `photos`, which is the image you pass in).
Pipe the JSON straight into that function.

Defaults to Anthropic Claude. Set ANTHROPIC_API_KEY in .env.
Pass a Qwen/… or meta-llama/… slug via --model to use DeepInfra instead
(requires DEEPINFRA_API_KEY).

Usage:
    uv run python scripts/generate_listing.py path/to/photo.jpg
    uv run python scripts/generate_listing.py photo.jpg --model Qwen/Qwen3-VL-235B-A22B-Instruct
    uv run python scripts/generate_listing.py photo.jpg --submit      # actually publish
    uv run python scripts/generate_listing.py photo.jpg --headless    # no browser window
"""

from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import os
import re
import sys
from pathlib import Path
from typing import Literal

import anthropic
from dotenv import load_dotenv
from openai import OpenAI
from pydantic import BaseModel, Field
from supabase import Client, create_client

# vinted.py lives at the repo root, not under scripts/. When this file is run
# directly, sys.path[0] is scripts/, so we have to add the repo root ourselves.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from vinted import create_vinted_post, format_results, search_vinted  # noqa: E402

load_dotenv()

DEEPINFRA_BASE_URL = "https://api.deepinfra.com/v1/openai"
# DeepInfra vision models (pass via --model to use):
#   Qwen/Qwen3-VL-235B-A22B-Instruct
#   Qwen/Qwen2.5-VL-32B-Instruct
#   meta-llama/Llama-3.2-11B-Vision-Instruct
DEFAULT_MODEL = "claude-sonnet-4-20250514"


def _is_anthropic_model(model: str) -> bool:
    """True when the model slug targets Anthropic rather than DeepInfra."""
    return model.startswith("claude-")

# Supabase persistence targets. The `scans` table + `similar_products` table
# + `scan-photos` storage bucket are created by the scans_and_similar_products
# migration. Column names on VintedListing are aligned 1:1 with `scans` so a
# row can be produced by splatting listing.model_dump() directly into an
# update.
SCANS_TABLE = "scans"
COMPS_TABLE = "similar_products"
PHOTO_BUCKET = "scan-photos"


# First pass: just a search query. Kept as its own model so we can reuse the
# same JSON-mode-with-schema pattern used for the full listing.
class SearchQuery(BaseModel):
    search_query: str = Field(
        description=(
            "Short Vinted search query (2-5 words) for finding comparable "
            "listings of the exact item in the photo. Prefer Danish if the "
            "type has a common Danish name, otherwise English. Include brand "
            "only if clearly visible. Examples: 'levis 501 blue jeans', "
            "'sort laeder jakke', 'nike air force 1'."
        )
    )


# Every field below is required — OpenAI structured outputs with strict=True
# demand it, and we want the model to commit to every input the Vinted form
# needs. Fields that may legitimately have no value (brand, size, material)
# are nullable so they can pass straight through to create_vinted_post, which
# accepts `None` for exactly those three.
class VintedListing(BaseModel):
    title: str = Field(
        description="Short, catchy Vinted listing title (under ~50 characters)."
    )
    description: str = Field(
        description=(
            "Full Vinted description in first person. Cover material, fit, "
            "any visible flaws, and measurements if you can estimate them. "
            "2-5 sentences."
        )
    )
    price: str = Field(
        description=(
            "Suggested listing price in DKK as a plain numeric string, "
            "e.g. '180'. No currency symbol, no decimals."
        )
    )
    category: str = Field(
        description=(
            "Exact Danish leaf category name as in the Vinted catalog on "
            "vinted.dk. Prefer a name from the category whitelist in the system "
            "prompt when it fits; otherwise another valid leaf. Must be a leaf, "
            "not a parent category."
        )
    )
    condition: Literal[1, 2, 3, 4, 6] = Field(
        description=(
            "Vinted condition id (locale-independent). "
            "6=New with tags, 1=New without tags, 2=Very good, "
            "3=Good, 4=Satisfactory."
        )
    )
    color: str = Field(
        description="Primary color of the item, in English (e.g. 'Black', 'Navy')."
    )
    brand: str | None = Field(
        description=(
            "Brand name if clearly visible from a logo/tag, or null if you "
            "cannot confidently identify it. Do not guess."
        )
    )
    size: Literal[
        "XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL", "4XL", "5XL"
    ] = Field(
        description=(
            "Letter size for the garment. MUST be exactly one of: XXS, XS, "
            "S, M, L, XL, XXL, XXXL, 4XL, 5XL. Estimate from the garment's "
            "apparent cut and proportions in the photo — never return EU "
            "numbers, waist measurements, or denim notation like 'W32 L30'. "
            "When in doubt, choose 'M'."
        )
    )
    material: str | None = Field(
        description=(
            "Primary material (e.g. 'Cotton', 'Leather', 'Polyester'), "
            "or null if not determinable from the photo."
        )
    )
    package_size: Literal["Small", "Medium", "Large"] = Field(
        default="Medium",
        description=(
            "Vinted shipping package size. "
            "Small = accessories/jewelry, Medium = most clothing/shoes, "
            "Large = jackets, boots, bulky items."
        ),
    )


# Common high-traffic Vinted.dk leaf names (see category_tree.txt). Injected
# into the system prompt so the model picks `category` from this set when it
# fits; otherwise another valid catalog leaf is acceptable.
COMMON_LEAF_CATEGORIES: tuple[str, ...] = (
    "Kapper og ponchoer",
    "Duffelcoats",
    "Trenchcoats",
    "Hoodies og sweatshirts",
    "Striktrøjer",
    "Cardigans",
    "Midikjoler",
    "Denimkjoler",
    "Skinnyjeans",
    "Boyfriend-jeans",
    "Jeans med lige ben",
    "T-shirts",
    "Bluser",
    "Sneakers",
    "Ankelstøvler",
    "Ballerinaer",
    "Løbesko",
    "Håndtasker",
    "Rygsække",
    "Skuldertasker",
    "Clutch-tasker",
    "Solbriller",
    "Parfume",
    "Makeup",
    "Ansigtspleje",
    "Ensfarvede t-shirts",
    "Cargo-shorts",
    "Chino-shorts",
    "Bærbare computere",
    "Mobiltelefoner",
    "Routere",
    "Hovedtelefoner & in ear-høretelefoner",
    "Bærbare højttalere",
    "Action-kameraer",
    "Etuier til mobiltelefoner",
    "Fiktion",
    "Vinylplader",
    "Blu-ray",
    "Brætspil",
    "Puslespil",
    "Akustiske guitarer",
    "Kaffemaskiner",
    "Støvsugere",
    "Sengetøjsæt",
    "Lysestager",
    "Yogamåtter",
    "Cykelhjelme",
    "Tennisketsjere",
    "Golftasker",
    "Bikinier og tankinis",
    "Hatte",
)

_CATEGORY_WHITELIST_TEXT = "\n".join(f"- {c}" for c in COMMON_LEAF_CATEGORIES)

SYSTEM_PROMPT_BASE = (
    "You generate ready-to-post listings for vinted.dk from a single photo. "
    "Fill every field. Be honest about flaws. For `brand` and `material`, "
    "return null when you cannot confidently identify them from what is "
    "actually visible — never invent them. For `size`, always pick a letter "
    "size from the allowed set (XXS, XS, S, M, L, XL, XXL, XXXL, 4XL, 5XL) "
    "based on the garment's cut and proportions; default to 'M' when "
    "truly unsure. Never output numeric sizes or denim notation.\n\n"
    "For `category`, output the exact Danish leaf name as in Vinted's catalog. "
    "Prefer the single best match from this list when the item fits one "
    "(copy spelling exactly, including punctuation). If none apply, choose "
    "another valid Vinted leaf category name.\n\n"
    f"{_CATEGORY_WHITELIST_TEXT}"
)

SEARCH_QUERY_SYSTEM_PROMPT = (
    "You write short search queries for vinted.dk. Given a photo of a "
    "second-hand item, produce a 2-5 word query that would find the most "
    "similar active listings. Prefer Danish if the type of item has a "
    "common Danish name (e.g. 'kjole', 'jakke', 'bukser'); otherwise use "
    "English. Include the brand ONLY if it is clearly visible from a "
    "logo or tag — never guess. Do not include colors unless they are "
    "unusual and helpful for narrowing. Output only the JSON object."
)

SEARCH_QUERY_USER_PROMPT = (
    "Write a Vinted search query that would surface listings most similar "
    "to the item in this photo."
)

USER_PROMPT = (
    "Create a complete Vinted listing for the item in this photo. Pick a "
    "fair second-hand price in DKK."
)


def _encode_image(path: Path) -> str:
    mime, _ = mimetypes.guess_type(path.name)
    if mime is None or not mime.startswith("image/"):
        mime = "image/jpeg"
    data = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{data}"


def _build_anthropic_client() -> anthropic.Anthropic:
    api_key = os.environ.get("ANTHROPIC_API_KEY")
    if not api_key:
        raise RuntimeError("ANTHROPIC_API_KEY is not set (add it to .env)")
    return anthropic.Anthropic(api_key=api_key)


def _build_deepinfra_client() -> OpenAI:
    api_key = os.environ.get("DEEPINFRA_API_KEY")
    if not api_key:
        raise RuntimeError("DEEPINFRA_API_KEY is not set (add it to .env)")
    return OpenAI(api_key=api_key, base_url=DEEPINFRA_BASE_URL)


# ---------------------------------------------------------------------------
# Supabase persistence
# ---------------------------------------------------------------------------
#
# Every stage of the pipeline writes to the `scans` row as soon as it has
# anything to say. The UI polls Supabase and mirrors the `status` column so
# users see AI progress in near real time. Keep these helpers thin and
# synchronous — they run inline in the middle of the pipeline and must not
# add meaningful latency.


def _build_supabase() -> Client:
    url = os.environ.get("SUPABASE_URL")
    key = os.environ.get("SUPABASE_SECRET_KEY")
    if not url or not key:
        raise RuntimeError(
            "SUPABASE_URL and SUPABASE_SECRET_KEY must be set (add them to .env)"
        )
    return create_client(url, key)


def _create_scan(sb: Client, model: str) -> str:
    """Insert a blank scan row (status='created') and return its id."""
    response = (
        sb.table(SCANS_TABLE)
        .insert({"status": "created", "model": model})
        .execute()
    )
    scan_id = response.data[0]["id"]
    print(f"[ok] scan row created: {scan_id}")
    return scan_id


def _update_scan(sb: Client, scan_id: str, fields: dict) -> None:
    """Patch the scans row. `status` updates are logged so the CLI trace
    matches what the UI sees."""
    sb.table(SCANS_TABLE).update(fields).eq("id", scan_id).execute()
    status = fields.get("status")
    if status:
        print(f"[ok] scan {scan_id[:8]} -> {status}")


def _upload_photo(sb: Client, scan_id: str, image_path: Path) -> str:
    """Upload the photo to the scan-photos bucket and return its public URL.

    Stored under `scans/{scan_id}/{filename}` so the UI can list every asset
    tied to a scan by prefix.
    """
    mime, _ = mimetypes.guess_type(image_path.name)
    if not mime or not mime.startswith("image/"):
        mime = "image/jpeg"
    object_path = f"scans/{scan_id}/{image_path.name}"
    sb.storage.from_(PHOTO_BUCKET).upload(
        path=object_path,
        file=image_path.read_bytes(),
        file_options={"content-type": mime},
    )
    return sb.storage.from_(PHOTO_BUCKET).get_public_url(object_path)


_PRICE_NUMERIC_RE = re.compile(r"[\d.,]+")


def _parse_price(raw: str) -> tuple[float | None, str | None]:
    """Parse a Vinted price string like '400.00 kr.' into (amount, currency).

    Vinted returns the seller's locale-formatted price. For the Danish site
    that's '400.00 kr.' but we also handle European '1.234,56' and the major
    currency symbols so this survives if the store switches locales.
    """
    amount: float | None = None
    match = _PRICE_NUMERIC_RE.search(raw)
    if match:
        token = match.group(0)
        if "," in token and "." in token:
            # European format: 1.234,56 — dot is thousands sep, comma is decimal
            token = token.replace(".", "").replace(",", ".")
        elif "," in token:
            token = token.replace(",", ".")
        try:
            amount = float(token)
        except ValueError:
            amount = None

    lower = raw.lower()
    if "kr" in lower:
        currency = "DKK"
    elif "€" in raw or "eur" in lower:
        currency = "EUR"
    elif "£" in raw or "gbp" in lower:
        currency = "GBP"
    elif "$" in raw or "usd" in lower:
        currency = "USD"
    else:
        currency = None
    return amount, currency


def _insert_comps(sb: Client, scan_id: str, comps: list[dict]) -> None:
    """Bulk-insert every Vinted comp as a similar_products row.

    `comps` is the raw list from vinted.search_vinted — each dict has
    title, brand, condition, size, price, url, image_url. Position is the
    rank in that list (0-indexed) so the UI can reconstruct the original
    order without a second sort.
    """
    if not comps:
        return
    rows = []
    for i, comp in enumerate(comps):
        amount, currency = _parse_price(comp.get("price", ""))
        rows.append(
            {
                "scan_id": scan_id,
                "position": i,
                "title": comp.get("title") or "",
                "brand": comp.get("brand") or None,
                "condition": comp.get("condition") or None,
                "size": comp.get("size") or None,
                "price_raw": comp.get("price") or "",
                "price_amount": amount,
                "price_currency": currency,
                "url": comp.get("url") or "",
                "image_url": comp.get("image_url") or None,
            }
        )
    sb.table(COMPS_TABLE).insert(rows).execute()
    print(f"[ok] persisted {len(rows)} comp(s) to {COMPS_TABLE}")


def _image_for_anthropic(image_path: Path) -> dict:
    """Build an Anthropic image content block from a local file."""
    mime, _ = mimetypes.guess_type(image_path.name)
    if mime is None or not mime.startswith("image/"):
        mime = "image/jpeg"
    data = base64.b64encode(image_path.read_bytes()).decode("ascii")
    return {
        "type": "image",
        "source": {"type": "base64", "media_type": mime, "data": data},
    }


def generate_search_query(
    image_path: Path, image_data_url: str, model: str
) -> str:
    """First pass: ask the vision model for a Vinted search query."""
    schema = json.dumps(SearchQuery.model_json_schema(), ensure_ascii=False)
    json_instruction = (
        "Respond with ONLY a single JSON object that conforms to this JSON "
        "Schema. No markdown, no prose, no code fences — just the JSON.\n\n"
        f"Schema:\n{schema}"
    )

    if _is_anthropic_model(model):
        client = _build_anthropic_client()
        response = client.messages.create(
            model=model,
            max_tokens=256,
            system=f"{SEARCH_QUERY_SYSTEM_PROMPT}\n\n{json_instruction}",
            messages=[
                {
                    "role": "user",
                    "content": [
                        _image_for_anthropic(image_path),
                        {"type": "text", "text": SEARCH_QUERY_USER_PROMPT},
                    ],
                }
            ],
        )
        content = response.content[0].text
    else:
        client = _build_deepinfra_client()
        system_prompt = f"{SEARCH_QUERY_SYSTEM_PROMPT}\n\n{json_instruction}"
        completion = client.chat.completions.create(
            model=model,
            messages=[
                {"role": "system", "content": system_prompt},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": SEARCH_QUERY_USER_PROMPT},
                        {"type": "image_url", "image_url": {"url": image_data_url}},
                    ],
                },
            ],
            response_format={"type": "json_object"},
        )
        content = completion.choices[0].message.content

    if not content:
        raise RuntimeError("empty response from model (search query)")
    return SearchQuery.model_validate_json(content).search_query.strip()


def generate_listing(
    image_path: Path,
    image_data_url: str,
    model: str,
    comps: list[dict],
) -> VintedListing:
    """Second pass: return a validated listing, grounded in `comps`.

    Dispatches to Anthropic or DeepInfra based on the model slug.
    """
    schema = json.dumps(VintedListing.model_json_schema(), ensure_ascii=False)

    if comps:
        comps_block = (
            "\n\nSimilar live Vinted listings (use these as pricing anchors "
            "and brand/material hints — but the item in the photo is "
            "authoritative, never describe the comps):\n\n"
            f"{format_results(comps)}"
        )
    else:
        comps_block = (
            "\n\nNo comparable Vinted listings were found for this item. "
            "Price from general knowledge of the Danish second-hand market."
        )

    json_instruction = (
        "Respond with ONLY a single JSON object that conforms to this JSON "
        "Schema. No markdown, no prose, no code fences — just the JSON.\n\n"
        f"Schema:\n{schema}"
    )
    system_prompt = f"{SYSTEM_PROMPT_BASE}{comps_block}\n\n{json_instruction}"

    if _is_anthropic_model(model):
        client = _build_anthropic_client()
        response = client.messages.create(
            model=model,
            max_tokens=1024,
            system=system_prompt,
            messages=[
                {
                    "role": "user",
                    "content": [
                        _image_for_anthropic(image_path),
                        {"type": "text", "text": USER_PROMPT},
                    ],
                }
            ],
        )
        content = response.content[0].text
    else:
        client = _build_deepinfra_client()
        completion = client.chat.completions.create(
            model=model,
            messages=[
                {"role": "system", "content": system_prompt},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": USER_PROMPT},
                        {"type": "image_url", "image_url": {"url": image_data_url}},
                    ],
                },
            ],
            response_format={"type": "json_object"},
        )
        content = completion.choices[0].message.content

    if not content:
        raise RuntimeError("empty response from model")
    return VintedListing.model_validate_json(content)


def build_listing(
    image_path: Path,
    model: str,
    headless: bool,
    sb: Client,
) -> tuple[str, VintedListing]:
    """Orchestrate the comp-grounded listing flow, persisting progress ASAP.

    Each stage boundary writes to the `scans` row *immediately* so a UI
    polling Supabase can render the AI's progress in near real time:

        created
          -> image_uploaded       (photo in bucket, URL on row)
          -> identified           (search_query written)
          -> searching_comps      (Vinted search in flight)
          -> comps_ready          (similar_products rows inserted)
          -> generating_listing   (second AI pass in flight)
          -> ready                (every VintedListing field on the row)

    On any exception we flip status to 'failed' with the error message and
    re-raise, so the UI can surface a terminal state instead of spinning.
    """
    scan_id = _create_scan(sb, model)

    try:
        photo_url = _upload_photo(sb, scan_id, image_path)
        _update_scan(
            sb,
            scan_id,
            {"status": "image_uploaded", "photos": [photo_url]},
        )

        image_data_url = _encode_image(image_path)

        query = generate_search_query(image_path, image_data_url, model)
        _update_scan(
            sb,
            scan_id,
            {"status": "identified", "search_query": query},
        )
        print(f"[ok] search query: {query}")

        _update_scan(sb, scan_id, {"status": "searching_comps"})
        comps: list[dict] = []
        try:
            comps = search_vinted(query, max_results=15, headless=headless)
        except Exception as exc:  # noqa: BLE001
            print(
                f"[warn] comp search failed, continuing without comps: {exc}",
                file=sys.stderr,
            )
        else:
            print(f"[ok] {len(comps)} comp(s) for grounding")

        # Insert comps BEFORE flipping status so the UI never sees
        # comps_ready with an empty similar_products table.
        _insert_comps(sb, scan_id, comps)
        _update_scan(sb, scan_id, {"status": "comps_ready"})

        _update_scan(sb, scan_id, {"status": "generating_listing"})
        listing = generate_listing(image_path, image_data_url, model, comps)
        _update_scan(
            sb,
            scan_id,
            {"status": "ready", **listing.model_dump()},
        )

        return scan_id, listing
    except Exception as exc:
        _update_scan(
            sb,
            scan_id,
            {"status": "failed", "error_message": str(exc)[:500]},
        )
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", type=Path, help="Path to the item photo.")
    parser.add_argument(
        "--model",
        default=DEFAULT_MODEL,
        help="DeepInfra model slug. Must support structured outputs.",
    )
    parser.add_argument(
        "--submit",
        action="store_true",
        help="Actually publish the listing (default: dry run — fills the form but stops before upload).",
    )
    parser.add_argument(
        "--headless",
        action="store_true",
        help="Run the browser headless (requires an existing cookies.txt).",
    )
    args = parser.parse_args()

    if not args.image.is_file():
        print(f"error: {args.image} is not a file", file=sys.stderr)
        return 1

    sb = _build_supabase()
    scan_id, result = build_listing(args.image, args.model, args.headless, sb)
    print(json.dumps(result.model_dump(), indent=2, ensure_ascii=False))

    # Feed the generated fields straight into create_vinted_post. The Pydantic
    # model's field names were picked to line up 1:1 with its kwargs (minus
    # `photos`, which is the image we just analyzed).
    try:
        if args.submit:
            _update_scan(sb, scan_id, {"status": "posting"})
        create_vinted_post(
            title=result.title,
            description=result.description,
            price=result.price,
            category=result.category,
            condition=result.condition,
            color=result.color,
            brand=result.brand,
            size=result.size,
            material=result.material,
            package_size=result.package_size,
            photos=[str(args.image)],
            submit=args.submit,
            headless=args.headless,
        )
        if args.submit:
            _update_scan(sb, scan_id, {"status": "posted"})
    except Exception as exc:
        _update_scan(
            sb,
            scan_id,
            {"status": "failed", "error_message": str(exc)[:500]},
        )
        raise
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
