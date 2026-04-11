"""Generate a Vinted listing from an item photo.

Outputs a JSON object whose fields exactly match the keyword arguments of
`vinted.create_vinted_post` (minus `photos`, which is the image you pass in).
Pipe the JSON straight into that function.

Uses DeepInfra's OpenAI-compatible endpoint. Set DEEPINFRA_API_KEY in .env.

Usage:
    uv run python scripts/generate_listing.py path/to/photo.jpg
    uv run python scripts/generate_listing.py photo.jpg --model Qwen/Qwen2.5-VL-72B-Instruct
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

load_dotenv()

DEEPINFRA_BASE_URL = "https://api.deepinfra.com/v1/openai"
# Must be vision-capable to actually see the photo. Text-only models will
# hallucinate from the filename. Other good options on DeepInfra:
#   Qwen/Qwen2.5-VL-32B-Instruct
#   Qwen/Qwen3-VL-30B-A3B-Instruct
#   meta-llama/Llama-3.2-11B-Vision-Instruct
DEFAULT_MODEL = "Qwen/Qwen3-VL-235B-A22B-Instruct"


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
    size: str | None = Field(
        description=(
            "Size as it would appear on the garment label, e.g. 'M', 'EU 42', "
            "'W32 L30'. Null if the item has no size or you cannot tell."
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
    "Fill every field. Be honest about flaws. When you cannot confidently "
    "identify brand, size, or material from what is actually visible, return "
    "null for those fields — never invent them. The category must be a "
    "real Danish leaf category from Vinted's catalog."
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


def generate_listing(image_path: Path, model: str) -> VintedListing:
    """Query the model and return a validated listing.

    Uses `response_format={"type": "json_object"}` (JSON mode) with the
    schema pasted into the system prompt, then validates with Pydantic.
    DeepInfra's strict structured-output mode isn't uniform across models,
    so this is the portable path.
    """
    api_key = os.environ.get("DEEPINFRA_API_KEY")
    if not api_key:
        raise RuntimeError("DEEPINFRA_API_KEY is not set (add it to .env)")
    client = OpenAI(api_key=api_key, base_url=DEEPINFRA_BASE_URL)
    image_url = _encode_image(image_path)

    schema = json.dumps(VintedListing.model_json_schema(), ensure_ascii=False)
    system_prompt = (
        f"{SYSTEM_PROMPT_BASE}\n\n"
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


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", type=Path, help="Path to the item photo.")
    parser.add_argument(
        "--model",
        default=DEFAULT_MODEL,
        help="DeepInfra model slug. Must support structured outputs.",
    )
    args = parser.parse_args()

    if not args.image.is_file():
        print(f"error: {args.image} is not a file", file=sys.stderr)
        return 1

    result = generate_listing(args.image, args.model)
    print(json.dumps(result.model_dump(), indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
