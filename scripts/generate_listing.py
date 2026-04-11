"""Generate a Vinted listing from an item photo.

Outputs a JSON object whose fields exactly match the keyword arguments of
`vinted.create_vinted_post` (minus `photos`, which is the image you pass in).
Pipe the JSON straight into that function.

Uses DeepInfra's OpenAI-compatible endpoint. Set DEEPINFRA_API_KEY in .env.

Usage:
    uv run python scripts/generate_listing.py path/to/photo.jpg
    uv run python scripts/generate_listing.py photo.jpg --model Qwen/Qwen2.5-VL-72B-Instruct
    uv run python scripts/generate_listing.py photo.jpg --submit      # actually publish
    uv run python scripts/generate_listing.py photo.jpg --headless    # no browser window
"""

from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import os
import sys
from pathlib import Path
from typing import Literal

from dotenv import load_dotenv
from openai import OpenAI
from pydantic import BaseModel, Field

# vinted.py lives at the repo root, not under scripts/. When this file is run
# directly, sys.path[0] is scripts/, so we have to add the repo root ourselves.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from vinted import create_vinted_post, format_results, search_vinted  # noqa: E402

load_dotenv()

DEEPINFRA_BASE_URL = "https://api.deepinfra.com/v1/openai"
# Must be vision-capable to actually see the photo. Text-only models will
# hallucinate from the filename. Other good options on DeepInfra:
#   Qwen/Qwen2.5-VL-32B-Instruct
#   Qwen/Qwen3-VL-30B-A3B-Instruct
#   meta-llama/Llama-3.2-11B-Vision-Instruct
DEFAULT_MODEL = "Qwen/Qwen3-VL-235B-A22B-Instruct"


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
            "Exact Danish leaf category name as it appears in the Vinted "
            "catalog dropdown on vinted.dk. Examples: 'Jeans', 'T-shirts', "
            "'Kjoler', 'Sneakers', 'Jakker'. Must be a leaf, not a parent."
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
        description=(
            "Vinted shipping package size. "
            "Small = accessories/jewelry, Medium = most clothing/shoes, "
            "Large = jackets, boots, bulky items."
        )
    )


SYSTEM_PROMPT_BASE = (
    "You generate ready-to-post listings for vinted.dk from a single photo. "
    "Fill every field. Be honest about flaws. For `brand` and `material`, "
    "return null when you cannot confidently identify them from what is "
    "actually visible — never invent them. For `size`, always pick a letter "
    "size from the allowed set (XXS, XS, S, M, L, XL, XXL, XXXL, 4XL, 5XL) "
    "based on the garment's cut and proportions; default to 'M' when "
    "truly unsure. Never output numeric sizes or denim notation. The "
    "category must be a real Danish leaf category from Vinted's catalog."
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


def _build_client() -> OpenAI:
    api_key = os.environ.get("DEEPINFRA_API_KEY")
    if not api_key:
        raise RuntimeError("DEEPINFRA_API_KEY is not set (add it to .env)")
    return OpenAI(api_key=api_key, base_url=DEEPINFRA_BASE_URL)


def generate_search_query(
    client: OpenAI, image_url: str, model: str
) -> str:
    """First pass: ask the vision model for a Vinted search query."""
    schema = json.dumps(SearchQuery.model_json_schema(), ensure_ascii=False)
    system_prompt = (
        f"{SEARCH_QUERY_SYSTEM_PROMPT}\n\n"
        "Respond with ONLY a single JSON object that conforms to this JSON "
        "Schema. No markdown, no prose, no code fences — just the JSON.\n\n"
        f"Schema:\n{schema}"
    )
    completion = client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": SEARCH_QUERY_USER_PROMPT},
                    {"type": "image_url", "image_url": {"url": image_url}},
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
    client: OpenAI,
    image_url: str,
    model: str,
    comps: list[dict],
) -> VintedListing:
    """Second pass: return a validated listing, grounded in `comps`.

    Uses `response_format={"type": "json_object"}` (JSON mode) with the
    schema pasted into the system prompt, then validates with Pydantic.
    DeepInfra's strict structured-output mode isn't uniform across models,
    so this is the portable path.
    """
    schema = json.dumps(VintedListing.model_json_schema(), ensure_ascii=False)

    if comps:
        # The photo is authoritative — comps are only a pricing/style anchor.
        # We say so explicitly so the model doesn't drift toward describing
        # the comps instead of the actual item.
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

    system_prompt = (
        f"{SYSTEM_PROMPT_BASE}"
        f"{comps_block}\n\n"
        "Respond with ONLY a single JSON object that conforms to this JSON "
        "Schema. No markdown, no prose, no code fences — just the JSON.\n\n"
        f"Schema:\n{schema}"
    )

    completion = client.chat.completions.create(
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": USER_PROMPT},
                    {"type": "image_url", "image_url": {"url": image_url}},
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
    image_path: Path, model: str, headless: bool
) -> VintedListing:
    """Orchestrate the two-call, comp-grounded listing flow.

    1. Encode the photo once, build one OpenAI client.
    2. Ask the model for a Vinted search query.
    3. Search Vinted for comps (graceful fallback to empty on error).
    4. Ask the model for the full listing, grounded in the comps.
    """
    client = _build_client()
    image_url = _encode_image(image_path)

    query = generate_search_query(client, image_url, model)
    print(f"[ok] search query: {query}")

    comps: list[dict] = []
    try:
        comps = search_vinted(
            query, max_results=15, headless=headless
        )
    except Exception as exc:  # noqa: BLE001
        print(
            f"[warn] comp search failed, continuing without comps: {exc}",
            file=sys.stderr,
        )
    else:
        print(f"[ok] {len(comps)} comp(s) for grounding")

    return generate_listing(client, image_url, model, comps)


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

    result = build_listing(args.image, args.model, args.headless)
    print(json.dumps(result.model_dump(), indent=2, ensure_ascii=False))

    # Feed the generated fields straight into create_vinted_post. The Pydantic
    # model's field names were picked to line up 1:1 with its kwargs (minus
    # `photos`, which is the image we just analyzed).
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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
