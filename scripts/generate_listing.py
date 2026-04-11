"""Generate a Vinted / Facebook Marketplace style listing from an image.

Usage:
    uv run python scripts/generate_listing.py path/to/photo.jpg
    uv run python scripts/generate_listing.py photo.jpg --model gpt-4o-2024-08-06

Requires the OPENAI_API_KEY environment variable to be set.
"""

from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import sys
from pathlib import Path

from openai import OpenAI
from pydantic import BaseModel, Field


class PriceSuggestion(BaseModel):
    amount: float = Field(description="Suggested listing price as a number.")
    currency: str = Field(description="ISO 4217 currency code, e.g. USD, EUR, DKK.")
    rationale: str = Field(
        description="Short justification for why this price is reasonable."
    )


class MarketplaceListing(BaseModel):
    title: str = Field(
        description="Short, catchy listing title (under 80 characters)."
    )
    description: str = Field(
        description=(
            "Full listing description written in first person, highlighting "
            "material, fit/size, standout features, and any flaws."
        )
    )
    category: str = Field(
        description="High-level category, e.g. 'Women > Dresses' or 'Electronics > Headphones'."
    )
    brand: str | None = Field(
        default=None,
        description="Brand name if visible or confidently inferable, otherwise null.",
    )
    color: str = Field(description="Primary color (or comma-separated colors).")
    material: str | None = Field(
        default=None,
        description="Primary material if identifiable (cotton, leather, plastic, ...).",
    )
    size: str | None = Field(
        default=None,
        description="Clothing/shoe size if visible, otherwise null.",
    )
    condition: str = Field(
        description="One of: New with tags, New without tags, Very good, Good, Satisfactory."
    )
    tags: list[str] = Field(
        description="5-10 short search keywords buyers might use."
    )
    price: PriceSuggestion
    notes: str | None = Field(
        default=None,
        description="Anything the seller should double-check before posting (flaws, uncertainty).",
    )


SYSTEM_PROMPT = (
    "You are an assistant that helps people resell second-hand items on "
    "Vinted and Facebook Marketplace. Given a photo of an item, produce a "
    "ready-to-post listing. Be honest about visible flaws and mark fields as "
    "null when you genuinely cannot tell from the image — do not invent "
    "brands, sizes, or materials. If the image clearly does not show a "
    "sellable item, refuse."
)

USER_PROMPT = (
    "Create a marketplace listing for the item in this photo. Fill every "
    "field you can justify from what you see. Pick a realistic second-hand "
    "price in the currency that best matches the item's likely market."
)


def _encode_image(path: Path) -> str:
    mime, _ = mimetypes.guess_type(path.name)
    if mime is None or not mime.startswith("image/"):
        # Fall back to jpeg — OpenAI accepts it for most photo formats.
        mime = "image/jpeg"
    data = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{data}"


def generate_listing(image_path: Path, model: str) -> MarketplaceListing | str:
    """Return a parsed listing, or a refusal string if the model refused."""
    client = OpenAI()
    image_url = _encode_image(image_path)

    completion = client.chat.completions.parse(
        model=model,
        messages=[
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": USER_PROMPT},
                    {"type": "image_url", "image_url": {"url": image_url}},
                ],
            },
        ],
        response_format=MarketplaceListing,
    )

    message = completion.choices[0].message
    if message.refusal:
        return message.refusal
    assert message.parsed is not None
    return message.parsed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image", type=Path, help="Path to the item photo.")
    parser.add_argument(
        "--model",
        default="gpt-4o-2024-08-06",
        help="OpenAI model with vision + structured output support.",
    )
    args = parser.parse_args()

    if not args.image.is_file():
        print(f"error: {args.image} is not a file", file=sys.stderr)
        return 1

    result = generate_listing(args.image, args.model)
    if isinstance(result, str):
        print(f"Model refused: {result}", file=sys.stderr)
        return 2

    print(json.dumps(result.model_dump(), indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
