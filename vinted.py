"""Create a Vinted listing by driving the web form with Playwright."""

import argparse
import json
import math
import random
import re
import time
from pathlib import Path
from urllib.parse import quote_plus, urlparse

from patchright.sync_api import BrowserContext, Page, TimeoutError as PWTimeout, sync_playwright

VINTED_URL = "https://www.vinted.dk"
NEW_ITEM_URL = f"{VINTED_URL}/items/new"


def _think(page: Page, min_ms: int = 300, max_ms: int = 800) -> None:
    """Random think-pause between user actions."""
    page.wait_for_timeout(random.randint(min_ms, max_ms))


# --- virtual cursor --------------------------------------------------------
#
# Playwright's `locator.click()` teleports the mouse — it dispatches a single
# mousemove straight to the target before pressing. DataDome logs mousemove
# events, so a teleport is a behavioral giveaway. The helpers below:
#
#   1. Track a virtual cursor position in module state (Playwright does not
#      expose the current mouse position anywhere readable).
#   2. On each click, sweep that cursor along a cubic bezier curve from the
#      previous position to a randomized point inside the target's bounding
#      box, with ease-in-out timing and sub-pixel jitter.
#   3. Hold down the button for a few dozen ms before releasing, which is
#      what a real hand does.
#
# None of this moves your OS cursor — the events are still CDP-synthesized,
# just shaped to look like real hand motion at the event-log level.

_CURSOR: dict[str, float | None] = {"x": None, "y": None}


def _reset_cursor() -> None:
    """Forget the cursor position — call at the start of each session."""
    _CURSOR["x"] = None
    _CURSOR["y"] = None


def _bezier_point(
    p0: tuple[float, float],
    p1: tuple[float, float],
    p2: tuple[float, float],
    p3: tuple[float, float],
    t: float,
) -> tuple[float, float]:
    """Point on a cubic bezier curve at parameter t in [0, 1]."""
    u = 1 - t
    return (
        u**3 * p0[0] + 3 * u**2 * t * p1[0] + 3 * u * t**2 * p2[0] + t**3 * p3[0],
        u**3 * p0[1] + 3 * u**2 * t * p1[1] + 3 * u * t**2 * p2[1] + t**3 * p3[1],
    )


def _init_cursor(page: Page) -> None:
    """On first use, drop the virtual cursor somewhere plausible in the viewport."""
    if _CURSOR["x"] is not None:
        return
    try:
        w, h = page.evaluate("() => [window.innerWidth, window.innerHeight]")
    except Exception:
        w, h = 1400, 900
    # Upper-middle of the viewport — like a user who just arrived
    _CURSOR["x"] = random.uniform(w * 0.3, w * 0.7)
    _CURSOR["y"] = random.uniform(h * 0.1, h * 0.3)
    page.mouse.move(_CURSOR["x"], _CURSOR["y"])


def _human_move(page: Page, target_x: float, target_y: float) -> None:
    """Sweep the virtual cursor along a cubic bezier to (target_x, target_y)."""
    _init_cursor(page)
    start_x = float(_CURSOR["x"])  # type: ignore[arg-type]
    start_y = float(_CURSOR["y"])  # type: ignore[arg-type]
    dx, dy = target_x - start_x, target_y - start_y
    dist = math.hypot(dx, dy)

    if dist < 3:
        page.mouse.move(target_x, target_y)
        _CURSOR["x"], _CURSOR["y"] = target_x, target_y
        return

    # Step count scales with distance (capped so short hops are snappy)
    n_steps = max(18, min(55, int(dist / 10)))

    # Perpendicular unit vector — for arc curvature
    perp_x, perp_y = -dy / dist, dx / dist
    # Curvature sign randomized; magnitude proportional to distance
    curvature = random.uniform(-0.25, 0.25) * dist

    # Two control points along the path, pushed sideways by curvature.
    # The asymmetric randomization keeps the arc from looking mechanical.
    c1 = (
        start_x + dx * random.uniform(0.20, 0.40) + perp_x * curvature * 0.7,
        start_y + dy * random.uniform(0.20, 0.40) + perp_y * curvature * 0.7,
    )
    c2 = (
        start_x + dx * random.uniform(0.60, 0.80) + perp_x * curvature * 0.4,
        start_y + dy * random.uniform(0.60, 0.80) + perp_y * curvature * 0.4,
    )
    p0 = (start_x, start_y)
    p3 = (target_x, target_y)

    for i in range(1, n_steps + 1):
        t = i / n_steps
        # Ease-in-out: slower at endpoints, faster in the middle
        eased_t = 0.5 - 0.5 * math.cos(t * math.pi)
        x, y = _bezier_point(p0, c1, c2, p3, eased_t)
        # Micro-tremor — real hands aren't perfectly on the ideal curve
        x += random.uniform(-0.6, 0.6)
        y += random.uniform(-0.6, 0.6)
        page.mouse.move(x, y)
        # Per-step dwell: faster in the middle, slower at ends
        speed_factor = math.sin(t * math.pi)  # 0 → 1 → 0
        dwell_ms = int(3 + (1 - speed_factor) * 7)  # 3-10ms
        page.wait_for_timeout(dwell_ms)

    _CURSOR["x"], _CURSOR["y"] = target_x, target_y


def _human_click(page: Page, locator, *, click_timeout: int = 5000) -> None:
    """Move to the element with a curved path, dwell briefly, then click.

    Drop-in replacement for `locator.click()`. Fires a real mousedown/mouseup
    pair so the page sees the expected event sequence.
    """
    locator.wait_for(state="visible", timeout=click_timeout)
    locator.scroll_into_view_if_needed()
    box = locator.bounding_box()
    if box is None:
        # display:contents elements etc. — fall back to Playwright's click
        locator.click(timeout=click_timeout)
        return
    # Land somewhere inside the box but not dead center (real clicks scatter)
    target_x = box["x"] + box["width"] * random.uniform(0.3, 0.7)
    target_y = box["y"] + box["height"] * random.uniform(0.3, 0.7)
    _human_move(page, target_x, target_y)
    page.wait_for_timeout(random.randint(20, 60))  # hand resting on target
    page.mouse.down()
    page.wait_for_timeout(random.randint(17, 47))  # click hold
    page.mouse.up()


def _human_type(page: Page, selector: str, text: str) -> None:
    """Type text char-by-char with a variable delay, like a human.

    Focuses the field first, clears it, then types each char with jitter.
    Every few characters we add a tiny extra pause, as if thinking.
    """
    el = page.locator(selector).first
    _human_click(page, el)
    _think(page, 75, 200)
    el.fill("")  # clear anything already there
    for i, ch in enumerate(text):
        page.keyboard.type(ch, delay=random.randint(8, 28))
        if random.random() < 0.07:  # occasional micro-pause
            page.wait_for_timeout(random.randint(60, 200))
    _think(page, 100, 300)


def _load_cookies(cookies_file: str | Path) -> list[dict]:
    """Load Playwright cookies from a JSON file written by _save_cookies."""
    return json.loads(Path(cookies_file).read_text())


def _save_cookies(context: BrowserContext, cookies_file: str | Path) -> None:
    """Dump all cookies on the context to a JSON file.

    We save everything Playwright gives us (httpOnly, secure, sameSite,
    expires) because DataDome's `datadome` cookie is flagged secure+httpOnly
    and missing those flags when we reload would invalidate the session.
    """
    cookies = context.cookies()
    Path(cookies_file).write_text(json.dumps(cookies, indent=2))


def _ensure_logged_in(
    page: Page,
    context: BrowserContext,
    cookies_path: Path,
    *,
    headless: bool,
) -> None:
    """Attach stored cookies, or prompt the user to log in manually.

    If ``cookies_path`` exists, its cookies are added to ``context`` and we
    return. Otherwise we navigate to Vinted, print a prompt, and block on
    ``input()`` until the user has finished logging in — then snapshot the
    resulting cookies so the next run can skip the prompt.

    Headless mode raises instead, since there's no window for the user to
    interact with. Run once headful to seed ``cookies.txt``.
    """
    if cookies_path.exists():
        context.add_cookies(_load_cookies(cookies_path))
        print(f"[ok] loaded cookies from {cookies_path}")
        return

    if headless:
        raise RuntimeError(
            f"{cookies_path} not found and headless=True — can't prompt "
            f"for manual login. Run once headful to create {cookies_path}."
        )

    _safe_goto(page, VINTED_URL)
    print("=" * 60)
    print(f"[login] No {cookies_path} found.")
    print("[login] Log in to Vinted in the browser window that just opened.")
    print("[login] When you're fully logged in, come back here and press Enter.")
    print("=" * 60)
    input()
    _save_cookies(context, cookies_path)
    print(f"[ok] saved cookies to {cookies_path}")


def _vinted_url_path(u: str) -> str:
    """Path segment of a URL, lowercased, no trailing slash — for comparisons."""
    p = urlparse(u).path.rstrip("/").lower()
    return p or "/"


def _vinted_needs_login(url: str) -> bool:
    """True if Vinted sent us to signup/login instead of the requested page."""
    path = _vinted_url_path(url)
    if "/member/signup" in path:
        return True
    if "/member/login" in path:
        return True
    # Some locales use a bare /login path
    if path.endswith("/login") or path == "/login":
        return True
    return False


def _prompt_relogin_vinted(
    page: Page,
    context: BrowserContext,
    cookies_path: Path,
) -> None:
    """Block until the user finishes logging in in the browser; persist cookies."""
    print("=" * 60)
    print("[login] Vinted redirected to sign-up / login (session may have expired).")
    print("[login] Log in (or complete sign-up choice) in the browser window.")
    print("[login] When you can browse Vinted while logged in, press Enter here.")
    print("=" * 60)
    input()
    _save_cookies(context, cookies_path)
    print(f"[ok] saved cookies to {cookies_path}")


def _safe_goto(
    page: Page,
    url: str,
    *,
    wait_until: str = "domcontentloaded",
    max_attempts: int = 3,
    context: BrowserContext | None = None,
    cookies_path: Path | None = None,
    headless: bool = False,
    max_relogin_prompts: int = 3,
) -> None:
    """Navigate to ``url``, transparently handling /session-refresh bounces.

    Vinted occasionally answers a request with a redirect through a
    ``/session-refresh?...`` URL that re-issues DataDome / session cookies
    and then bounces the browser somewhere — sometimes the intended page,
    sometimes the domain root. We wait the refresh out, and if it drops us
    on the wrong page we re-issue the navigation (the session should be
    fresh by then so the second request usually sticks).

    If the bounce lands on signup/login (expired or invalid session), we
    prompt for manual login when ``context`` and ``cookies_path`` are set
    and ``headless`` is false — then save cookies and retry navigation.
    """

    def _path_of(u: str) -> str:
        # Compare origin+path only — query strings and fragments vary.
        return u.split("?", 1)[0].split("#", 1)[0].rstrip("/")

    target_path = _path_of(url)
    relogin_prompts = 0
    attempt = 0

    while attempt < max_attempts:
        attempt += 1
        try:
            page.goto(url, wait_until=wait_until)
        except PWTimeout:
            # Navigation itself can time out mid-refresh; fall through and
            # inspect page.url below — we may still have landed usefully.
            print(f"[warn] goto({url}) timed out on attempt {attempt}")

        # If we land on /session-refresh, wait for the client-side bounce.
        if "/session-refresh" in page.url:
            print(f"[info] session-refresh intercept at {page.url}; waiting…")
            try:
                page.wait_for_url(
                    lambda u: "/session-refresh" not in u,
                    timeout=15000,
                )
            except PWTimeout:
                print("[warn] session-refresh didn't clear in 15s; retrying")
                continue

        if _path_of(page.url) == target_path:
            return  # exactly where we asked for

        # Session refresh sent us to auth UI — let the user sign in again.
        if _vinted_needs_login(page.url):
            can_prompt = (
                context is not None
                and cookies_path is not None
                and not headless
            )
            if not can_prompt:
                raise RuntimeError(
                    f"redirected to login/signup at {page.url} — session not valid. "
                    f"Run without --headless so you can log in again, or refresh "
                    f"{cookies_path} with a valid cookie export."
                )
            relogin_prompts += 1
            if relogin_prompts > max_relogin_prompts:
                raise RuntimeError(
                    f"still on auth page after {max_relogin_prompts} login prompt(s); "
                    f"last url: {page.url}"
                )
            _prompt_relogin_vinted(page, context, cookies_path)
            attempt = 0
            page.wait_for_timeout(random.randint(300, 700))
            continue

        # Refresh dropped us on some other page (often the domain root).
        # Try once more — the session should be fresh so the second request
        # should actually reach the target.
        print(
            f"[info] after session-refresh landed at {page.url}; "
            f"retrying navigation to {url}"
        )
        page.wait_for_timeout(random.randint(300, 700))

    raise RuntimeError(
        f"failed to reach {url} after {max_attempts} attempts; "
        f"stuck at {page.url}"
    )


def create_vinted_post(
    title: str,
    description: str,
    price: str,
    category: str,
    condition: str | int,
    color: str,
    photos: list[str],
    brand: str | None = None,
    size: str | None = None,
    material: str | None = None,
    package_size: str = "Medium",
    cookies_file: str | Path = "cookies.txt",
    headless: bool = False,
    submit: bool = False,
) -> None:
    """Create a Vinted listing.

    Fills the form at /items/new step-by-step. Each field may unlock more
    fields, so we wait for them to appear before moving on.

    Set `submit=False` (default) to stop before clicking Upload — useful
    while iterating. Set `submit=True` to actually publish.

    `condition` is a Vinted condition id (1, 2, 3, 4, or 6) or an English
    alias such as "satisfactory" or "very_good" — not translated UI text.

    `size` is matched against the size dropdown's rows on alphanumeric
    tokens, so locale-neutral labels like "M", "EU 42", or "W32 L30" work
    on any vinted.* domain (see `_pick_size`).

    `color` and `material` strings are ignored for selection: the first option
    in each dropdown is chosen (locale-independent).
    """
    cookies_path = Path(cookies_file)
    _reset_cursor()

    with sync_playwright() as pw:
        # patchright works best with a persistent context + no UA/viewport/locale
        # overrides — custom values create fingerprint mismatches against the
        # patched Chromium's built-in identity. See patchright README "Best Practices".
        user_data_dir = Path(".patchright-profile").absolute()
        user_data_dir.mkdir(exist_ok=True)
        context = pw.chromium.launch_persistent_context(
            user_data_dir=str(user_data_dir),
            channel="chrome",  # use real Chrome, not bundled Chromium — less detectable
            headless=headless,
            no_viewport=True,
            # Regional consistency — a vinted.dk visitor should look Danish top
            # to bottom. locale sets navigator.language + Accept-Language header,
            # timezone_id sets Intl.DateTimeFormat().resolvedOptions().timeZone,
            # geolocation covers the HTML5 geolocation API.
            locale="da-DK",
            timezone_id="Europe/Copenhagen",
            geolocation={"latitude": 55.6761, "longitude": 12.5683, "accuracy": 50},
            permissions=["geolocation"],
            color_scheme="light",
        )
        page = context.pages[0] if context.pages else context.new_page()

        _ensure_logged_in(page, context, cookies_path, headless=headless)

        _safe_goto(
            page,
            NEW_ITEM_URL,
            context=context,
            cookies_path=cookies_path,
            headless=headless,
        )
        page.wait_for_selector('[data-testid="title--input"]', timeout=15000)
        print(f"[ok] loaded: {page.url} — title bar: {page.title()}")
        _think(page, 750, 1500)  # user looks at the page for a beat

        # --- photos ---
        if photos:
            page.locator('input[name="photos"]').set_input_files(photos)
            _think(page, 900, 1750)  # wait for thumbnail + "look at it"
            print(f"[ok] uploaded {len(photos)} photo(s)")

        # --- title / description ---
        _human_type(page, '[data-testid="title--input"]', title)
        print("[ok] title typed")
        _think(page)
        _human_type(page, '[data-testid="description--input"]', description)
        print("[ok] description typed")
        _think(page)

        # --- category (unlocks brand/size/condition/color/material) ---
        _pick_category(page, category)
        print(f"[ok] category: {category}")
        _think(page)

        # --- brand: click #empty-brand when no name; else search for `brand` ---
        if brand:
            _pick_dropdown(page, "brand-select-dropdown", brand, search=True)
            print(f"[ok] brand: {brand}")
        else:
            _pick_brand_empty(page)
            print("[ok] brand: #empty-brand")
        _think(page)

        # --- size (only shown for some categories) ---
        if size and page.locator('[data-testid="size-select-dropdown-input"]').count():
            _pick_size(page, size)
            print(f"[ok] size: {size}")
            _think(page)

        # --- condition (by stable Vinted id, not translated label text) ---
        _pick_condition(page, condition)
        print(f"[ok] condition: {condition}")
        _think(page)

        # --- colours (multi-select): first list row only; `color` arg ignored ---
        _pick_dropdown_first_option(page, "color-select-dropdown", multi=True)
        print("[ok] color: first option")
        _think(page)

        # --- material (when shown): first list row; `material` arg ignored ---
        if page.locator('[data-testid="category-material-multi-list-input"]').count():
            _pick_dropdown_first_option(
                page, "category-material-multi-list", multi=True
            )
            print("[ok] material: first option")
            _think(page)

        # --- price ---
        _human_type(page, '[data-testid="price-input--input"]', str(price))
        print(f"[ok] price: {price}")
        _think(page)

        # --- package size (Small / Medium / Large → radios 1/2/3) ---
        _pick_package_size(page, package_size)
        print(f"[ok] package size: {package_size}")
        _think(page, 600, 1250)  # "last look before submitting"

        if submit:
            _human_click(
                page, page.locator('[data-testid="upload-form-save-button"]').first
            )
            page.wait_for_timeout(2500)
            print(f"[ok] submitted — now at: {page.url}")

        print("[pause] holding window open for 60s before closing…")
        _save_cookies(context, cookies_path)
        print(f"[ok] saved cookies to {cookies_path}")
        page.wait_for_timeout(60000)

        # Always refresh cookies.txt — DataDome rotates its cookies on every
        # session, so persisting the latest set keeps future runs warm.

        context.close()


def _dump(page: Page, name: str, selector: str = "body") -> None:
    """Save the outerHTML of a selector to debug_<name>.html."""
    try:
        html = page.locator(selector).first.evaluate("el => el.outerHTML")
    except Exception:
        html = page.content()
    Path(f"debug_{name}.html").write_text(html)
    print(f"[debug] wrote debug_{name}.html ({len(html)} chars)")


_PKG_INDEX = {"small": 1, "medium": 2, "large": 3}

# Vinted condition row ids (stable across locales; labels are translated).
_CONDITION_IDS = frozenset({1, 2, 3, 4, 6})
_CONDITION_ALIASES: dict[str, int] = {
    "new_with_tags": 6,
    "new_without_tags": 1,
    "very_good": 2,
    "good": 3,
    "satisfactory": 4,
}


def _resolve_condition_id(condition: str | int) -> int:
    """Map a Vinted condition to the numeric id used in data-testid='condition-N'."""
    if isinstance(condition, int):
        if condition not in _CONDITION_IDS:
            raise ValueError(f"unknown condition id {condition}; expected one of {_CONDITION_IDS}")
        return condition
    raw = str(condition).strip()
    if raw.isdigit():
        n = int(raw)
        if n not in _CONDITION_IDS:
            raise ValueError(f"unknown condition id {n}; expected one of {_CONDITION_IDS}")
        return n
    key = re.sub(r"\s+", "_", raw.lower())
    if key in _CONDITION_ALIASES:
        return _CONDITION_ALIASES[key]
    raise ValueError(
        f"unknown condition {condition!r}; pass id 1,2,3,4,6 or English alias: "
        f"{', '.join(sorted(_CONDITION_ALIASES))}"
    )


def _pick_package_size(page: Page, size: str) -> None:
    idx = _PKG_INDEX[size.lower()]
    cell = page.locator(f'[data-testid="{idx}-package-size--cell"]').first
    _think(page, 200, 450)
    _human_click(page, cell)


def _pick_brand_empty(page: Page) -> None:
    """Open brand dropdown and select the 'no brand' row (id=empty-brand)."""
    testid_prefix = "brand-select-dropdown"
    trigger = page.locator(f'[data-testid="{testid_prefix}-input"]').first
    _think(page, 150, 350)
    _human_click(page, trigger)
    content_sel = f'[data-testid="{testid_prefix}-content"]'
    try:
        page.wait_for_selector(content_sel, timeout=5000)
    except PWTimeout:
        _dump(page, f"{testid_prefix}_no_open")
        raise
    _think(page, 200, 450)
    row = page.locator("#empty-brand").first
    _think(page, 100, 250)
    _human_click(page, row, click_timeout=5000)
    _think(page, 150, 350)


def _pick_dropdown(
    page: Page,
    testid_prefix: str,
    value: str,
    *,
    multi: bool = False,
    search: bool = False,
) -> None:
    """Open <prefix>-input, optionally search, click the option matching `value`.

    If `multi=True` the dropdown stays open after picking — we press Escape.
    """
    trigger = page.locator(f'[data-testid="{testid_prefix}-input"]').first
    _think(page, 150, 350)
    _human_click(page, trigger)

    content_sel = f'[data-testid="{testid_prefix}-content"]'
    try:
        page.wait_for_selector(content_sel, timeout=5000)
    except PWTimeout:
        _dump(page, f"{testid_prefix}_no_open")
        raise
    _think(page, 200, 450)  # user scans the list

    if search:
        box = page.locator(f"{content_sel} input[type='text']").first
        if box.count():
            _human_click(page, box)
            _think(page, 75, 175)
            for ch in value:
                page.keyboard.type(ch, delay=random.randint(10, 28))
            _think(page, 200, 400)

    try:
        option = (
            page.locator(content_sel).get_by_text(value, exact=True).first
        )
        _think(page, 100, 250)
        _human_click(page, option, click_timeout=5000)
    except PWTimeout:
        _dump(page, f"{testid_prefix}_no_match", content_sel)
        raise RuntimeError(f"'{value}' not found in {testid_prefix}")

    if multi:
        _think(page, 150, 350)
        page.keyboard.press("Escape")
    _think(page, 150, 350)


def _pick_dropdown_first_option(
    page: Page,
    testid_prefix: str,
    *,
    multi: bool = False,
) -> None:
    """Open dropdown and click the first selectable row (no text matching)."""
    trigger = page.locator(f'[data-testid="{testid_prefix}-input"]').first
    _think(page, 150, 350)
    _human_click(page, trigger)

    content_sel = f'[data-testid="{testid_prefix}-content"]'
    try:
        page.wait_for_selector(content_sel, timeout=5000)
    except PWTimeout:
        _dump(page, f"{testid_prefix}_no_open")
        raise
    _think(page, 200, 450)

    # Same row pattern as category/condition lists: li > role=button cell
    option = page.locator(f"{content_sel} li [role='button']").first
    try:
        _think(page, 100, 250)
        _human_click(page, option, click_timeout=5000)
    except PWTimeout:
        _dump(page, f"{testid_prefix}_empty", content_sel)
        raise RuntimeError(f"no selectable rows in {testid_prefix}")

    if multi:
        _think(page, 150, 350)
        page.keyboard.press("Escape")
    _think(page, 150, 350)


_SIZE_TOKEN_RE = re.compile(r"[a-z0-9]+")


def _normalize_size_tokens(label: str) -> set[str]:
    """Break a size label into lowercase alphanumeric tokens for matching.

    "XXS / 32 / 4" -> {'xxs', '32', '4'}
    "EU 42" -> {'eu', '42'}
    "W32 L30" -> {'w32', 'l30'}
    """
    return set(_SIZE_TOKEN_RE.findall(label.lower()))


def _match_size_row(query: str, rows: list[dict]) -> int | None:
    """Pick the index of the row whose title best matches `query`.

    Scoring is by token-set overlap after lowercasing. Rows whose titles are
    a proper superset of the query's tokens are preferred (so "M" matches
    "M / 38 / 10" over "XXL / 44 / 16" — zero overlap there — and over
    "M / 38 / 10" vs something like "Other" which has no token overlap).
    """
    q_tokens = _normalize_size_tokens(query)
    if not q_tokens:
        return None

    best_idx: int | None = None
    best_score = 0
    for i, row in enumerate(rows):
        r_tokens = _normalize_size_tokens(row["title"])
        overlap = len(q_tokens & r_tokens)
        if overlap == 0:
            continue
        # Prefer rows where every query token is present in the row.
        fully_contained = q_tokens.issubset(r_tokens)
        # Score: (fully_contained bonus, overlap count, -row-token-count)
        # fewer extra tokens in the row breaks ties toward the tighter match.
        score = overlap * 10 + (5 if fully_contained else 0) - len(r_tokens)
        if score > best_score or best_idx is None:
            best_score = score
            best_idx = i
    return best_idx


def _pick_size(page: Page, size: str) -> None:
    """Open the size dropdown and click the row matching `size` by token overlap.

    Every row carries a stable id (data-testid="size-N") that does not depend
    on the UI language, but the IDs themselves vary per category so we can't
    hard-code them. Instead we read each row's visible title and match against
    `size` on alphanumeric tokens — letter sizes ("M"), numeric sizes ("38"),
    and denim sizes ("W32 L30") are locale-independent, so this works on
    vinted.dk / .fr / .de / .pl / etc. without translation tables.

    Rows whose labels ARE translated (e.g. "Én størrelse" / "One size",
    "Andet" / "Other") have no alphanumeric tokens to share with an English
    query and will not match — pass the size as it appears on the garment
    label instead, or leave it None.
    """
    testid_prefix = "size-select-dropdown"
    trigger = page.locator(f'[data-testid="{testid_prefix}-input"]').first
    _think(page, 150, 350)
    _human_click(page, trigger)

    content_sel = f'[data-testid="{testid_prefix}-content"]'
    try:
        page.wait_for_selector(content_sel, timeout=5000)
    except PWTimeout:
        _dump(page, f"{testid_prefix}_no_open")
        raise
    _think(page, 200, 450)

    # Collect (testid, title) for every clickable size row.
    row_locators = page.locator(
        f'{content_sel} [role="button"][data-testid^="size-"]'
    ).all()
    rows: list[dict] = []
    for row in row_locators:
        testid = row.get_attribute("data-testid") or ""
        # Skip the per-row --title / --suffix children — only the parent row
        # is role=button, but filter defensively in case Vinted adds more.
        if not testid.startswith("size-") or "--" in testid:
            continue
        title_el = row.locator('[data-testid$="--title"]').first
        title = title_el.text_content() if title_el.count() else row.text_content()
        rows.append({"testid": testid, "title": (title or "").strip()})

    if not rows:
        _dump(page, f"{testid_prefix}_empty", content_sel)
        raise RuntimeError(f"no size rows visible in {testid_prefix}")

    idx = _match_size_row(size, rows)
    if idx is None:
        labels = ", ".join(f"{r['testid']}={r['title']!r}" for r in rows)
        _dump(page, f"{testid_prefix}_no_match", content_sel)
        raise RuntimeError(f"no size match for {size!r}; available rows: {labels}")

    chosen = rows[idx]
    option = page.locator(f'[data-testid="{chosen["testid"]}"]').first
    _think(page, 100, 250)
    _human_click(page, option, click_timeout=5000)
    _think(page, 150, 350)


def _pick_condition(page: Page, condition: str | int) -> None:
    """Open the condition list and pick by stable id (data-testid='condition-N')."""
    testid_prefix = "category-condition-single-list"
    try:
        cid = _resolve_condition_id(condition)
    except ValueError as e:
        raise RuntimeError(str(e)) from e

    trigger = page.locator(f'[data-testid="{testid_prefix}-input"]').first
    _think(page, 150, 350)
    _human_click(page, trigger)

    content_sel = f'[data-testid="{testid_prefix}-content"]'
    try:
        page.wait_for_selector(content_sel, timeout=5000)
    except PWTimeout:
        _dump(page, f"{testid_prefix}_no_open")
        raise
    _think(page, 200, 450)

    option = page.locator(f'{content_sel} [data-testid="condition-{cid}"]').first
    try:
        _think(page, 100, 250)
        _human_click(page, option, click_timeout=5000)
    except PWTimeout:
        _dump(page, f"{testid_prefix}_no_match", content_sel)
        raise RuntimeError(
            f"condition id {cid} not found in {testid_prefix} (wrong category?)"
        )

    _think(page, 150, 350)


def _pick_category(page: Page, category: str) -> None:
    """Open the category dropdown, search by text, click the leaf match."""
    trigger = page.locator('[data-testid="catalog-select-dropdown-input"]').first
    _think(page, 150, 350)
    _human_click(page, trigger)
    page.wait_for_selector("#catalog-search-input", timeout=5000)
    _think(page, 200, 450)

    search = page.locator("#catalog-search-input").first
    _human_click(page, search)
    _think(page, 75, 175)
    for ch in category:
        page.keyboard.type(ch, delay=random.randint(10, 28))
    _think(page, 250, 500)  # debounce + user-read

    try:
        option = page.locator(
            '[data-testid="catalog-select-dropdown-content"]'
        ).get_by_text(category, exact=True).first
        _think(page, 100, 250)
        _human_click(page, option, click_timeout=5000)
    except PWTimeout:
        _dump(page, "category_fail", '[data-testid="catalog-select-dropdown-content"]')
        raise RuntimeError(f"no category match for '{category}'")
    # wait for the "Brand" field to appear, which confirms the category was accepted
    try:
        page.wait_for_selector(
            '[data-testid="brand-select-dropdown-input"]', timeout=8000
        )
    except PWTimeout:
        _dump(page, "category_no_brand", "body")
        raise


# --- search ----------------------------------------------------------------
#
# Each result in the catalog grid is a div[data-testid="grid-item"]. The
# overlay anchor inside it carries a `title` attribute in a fixed Danish
# format that packs everything we care about in one place, e.g.:
#
#   "Levis 512 bootcut 33x32, varemærke: Levi's, artiklens stand: Meget god,
#    størrelse: EU 50 | W33, 400.00 kr., 425.00 kr. omfatter Køberbeskyttelse"
#
# Parsing that one string is more reliable than chasing five different
# nested spans — Vinted reshuffles its DOM more often than its aria labels.
# Thumbnail: img[data-testid$="--image--img"] inside the same grid-item.

_LISTING_RE = re.compile(
    r"^(?P<title>.*?), "
    r"varemærke: (?P<brand>.*?), "
    r"artiklens stand: (?P<condition>.*?), "
    r"størrelse: (?P<size>.*?), "
    r"(?P<price>[\d.,]+\s*kr\.)",
)


def _normalize_listing_title_attr(raw: str) -> str:
    """Collapse odd whitespace so strict regexes match real `title` attributes."""
    s = (raw or "").replace("\xa0", " ").strip()
    s = re.sub(r"\s+", " ", s)
    return s


def _parse_grid_rows(rows: list[dict], max_results: int) -> list[dict]:
    """Apply `_LISTING_RE` to scraped row dicts (title, href, image_url)."""
    results: list[dict] = []
    for row in rows:
        if len(results) >= max_results:
            break
        title_attr = _normalize_listing_title_attr(row.get("title") or "")
        href = row.get("href") or ""
        image_url = row.get("image_url") or ""
        m = _LISTING_RE.match(title_attr)
        if not m:
            continue
        results.append(
            {
                "title": m.group("title").strip(),
                "brand": m.group("brand").strip(),
                "condition": m.group("condition").strip(),
                "size": m.group("size").strip(),
                "price": m.group("price").strip().replace("\xa0", " "),
                "url": href,
                "image_url": image_url,
            }
        )
    return results


_GRID_ROW_JS = """() => {
    const nodes = document.querySelectorAll('[data-testid="grid-item"]');
    const out = [];
    for (const el of nodes) {
        let a = el.querySelector('a[data-testid$="--overlay-link"]');
        if (!a) {
            const links = el.querySelectorAll('a[href*="/items/"]');
            a = links.length ? links[0] : null;
        }
        if (!a) continue;
        let img = el.querySelector('img[data-testid$="--image--img"]');
        if (!img) img = el.querySelector('img[src*="vinted"]');
        const title = (
            a.getAttribute('title') ||
            a.getAttribute('aria-label') ||
            ''
        ).trim();
        out.push({
            title: title,
            href: a.getAttribute('href') || '',
            image_url: (img && img.getAttribute('src')) || '',
        });
    }
    return out;
}"""


def _collect_grid_rows(page: Page) -> list[dict]:
    return page.evaluate(_GRID_ROW_JS)


def search_vinted(
    query: str,
    max_results: int = 20,
    cookies_file: str | Path = "cookies.txt",
    headless: bool = False,
) -> list[dict]:
    """Search Vinted by text query and return a list of listing dicts.

    Each dict has: title, brand, condition, size, price, url, image_url.
    Uses the same persistent-context + cookie flow as create_vinted_post so
    DataDome sees a consistent session.
    """
    cookies_path = Path(cookies_file)
    _reset_cursor()

    timings: list[tuple[str, float]] = []
    search_t0 = time.perf_counter()

    def _mark(label: str, t_start: float) -> None:
        timings.append((label, time.perf_counter() - t_start))

    with sync_playwright() as pw:
        t = time.perf_counter()
        user_data_dir = Path(".patchright-profile").absolute()
        user_data_dir.mkdir(exist_ok=True)
        context = pw.chromium.launch_persistent_context(
            user_data_dir=str(user_data_dir),
            channel="chrome",
            headless=headless,
            no_viewport=True,
            locale="da-DK",
            timezone_id="Europe/Copenhagen",
            geolocation={"latitude": 55.6761, "longitude": 12.5683, "accuracy": 50},
            permissions=["geolocation"],
            color_scheme="light",
        )
        _mark("launch_persistent_context", t)

        t = time.perf_counter()
        page = context.pages[0] if context.pages else context.new_page()
        _mark("get_or_new_page", t)

        t = time.perf_counter()
        _ensure_logged_in(page, context, cookies_path, headless=headless)
        _mark("ensure_logged_in", t)

        search_url = f"{VINTED_URL}/catalog?search_text={quote_plus(query)}"
        t = time.perf_counter()
        _safe_goto(
            page,
            search_url,
            context=context,
            cookies_path=cookies_path,
            headless=headless,
        )
        _mark("page.goto(search)", t)

        try:
            t = time.perf_counter()
            page.wait_for_selector('[data-testid="grid-item"]', timeout=15000)
            _mark("wait_for_selector(grid-item)", t)
        except PWTimeout:
            _dump(page, "search_no_grid")
            context.close()
            raise RuntimeError(f"no grid items appeared for query '{query}'")

        print(f"[ok] loaded search: {page.url}")

        # Grid cells mount before overlay `title` / images hydrate; poll briefly.
        page.wait_for_timeout(random.randint(400, 900))

        t_scrape = time.perf_counter()
        results: list[dict] = []
        rows: list[dict] = []
        for attempt in range(12):
            rows = _collect_grid_rows(page)
            results = _parse_grid_rows(rows, max_results)
            if results:
                break
            # Nudge lazy rows and give the client time to fill accessibility text.
            if attempt % 3 == 2:
                try:
                    page.evaluate("() => { window.scrollBy(0, 420); }")
                except Exception:
                    pass
            page.wait_for_timeout(600)
        _mark("scrape grid (poll + parse)", t_scrape)

        print(f"[ok] parsed {len(results)} listing(s)")
        if not results and rows:
            sample = _normalize_listing_title_attr(rows[0].get("title") or "")
            print(
                f"[info] {len(rows)} grid tile(s) but none matched the Danish title "
                f"pattern; first title (trimmed)={sample[:280]!r}"
            )

        # Always refresh cookies.txt — DataDome rotates its cookies on every
        # session, so persisting the latest set keeps future runs warm.
        t = time.perf_counter()
        _save_cookies(context, cookies_path)
        _mark("save_cookies", t)
        print(f"[ok] saved cookies to {cookies_path}")

        t = time.perf_counter()
        context.close()
        _mark("context.close()", t)

    total = time.perf_counter() - search_t0
    # Longest steps first — easy to spot bottlenecks
    ranked = sorted(timings, key=lambda x: -x[1])
    width = max(len(lbl) for lbl, _ in timings) if timings else 0
    print()
    print("[timing] search_vinted (slowest first)")
    for lbl, sec in ranked:
        print(f"  {lbl:{width}s}  {sec:8.3f}s")
    print(f"  {'TOTAL'.ljust(width)}  {total:8.3f}s")

    return results


def format_results(results: list[dict]) -> str:
    """Pretty-print search results as Title/Condition/Size/Price/Image blocks."""
    blocks = []
    for r in results:
        img = r.get("image_url") or ""
        blocks.append(
            f"Title: {r['title']}\n"
            f"Condition: {r['condition']}\n"
            f"Size: {r['size']}\n"
            f"Price: {r['price']}\n"
            f"Image: {img}"
        )
    return "\n\n".join(blocks)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Test-drive create_vinted_post")
    parser.add_argument(
        "--submit",
        action="store_true",
        help="Actually publish the listing (default: dry run)",
    )
    parser.add_argument(
        "--headless",
        action="store_true",
        help="Run browser headless",
    )
    parser.add_argument(
        "--search",
        metavar="QUERY",
        help="Instead of creating a listing, search Vinted for QUERY and print results",
    )
    parser.add_argument(
        "--max-results",
        type=int,
        default=20,
        help="Max search results to return (default: 20)",
    )
    args = parser.parse_args()

    if args.search:
        results = search_vinted(
            query=args.search,
            max_results=args.max_results,
            headless=args.headless,
        )
        print()
        print(format_results(results))
        raise SystemExit(0)

    create_vinted_post(
        title="Levi's 501 straight leg jeans",
        description=(
            "Classic Levi's 501 in a dark indigo wash. Worn only a handful of times, "
            "so the denim is still crisp with loads of life left. Straight leg, "
            "button fly, sits at the waist. 100% cotton, no stretch. "
            "No rips, stains or fading. Smoke-free home. "
            "Measurements laid flat: waist 38 cm, inseam 81 cm. "
            "Happy to bundle with other items in my closet — just message me!"
        ),
        price="180",
        category="Kapper og ponchoer",
        condition=4,  # Satisfactory — numeric id is locale-independent
        color="Black",
        size="XXXS / 30 / 2",
        material="Acrylic",
        photos=["tmp/IMG_2281.jpg"],
        package_size="Medium",
        submit=args.submit,
        headless=args.headless,
    )
