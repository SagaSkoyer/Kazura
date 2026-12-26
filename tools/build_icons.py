"""Regenerate the Kazura extension icons from the real logo art.

The icons are the book/speech-bubble mark on transparency — the bare brand
mark, with no tile, no gradient and no background of any kind. The extension's
own icons are the TwoTone mark (Logos/TwoTone.png): black line work with the
inside of the outline filled cream; `ICON_INK` / `ICON_FILL` say why. The
same art in cream is `icons/logo-cream.png`, for the popup app bar and the
player splash, and it is what `client/src/components/layout/header.tsx` and the
signed-out splash draw. It also writes one asset that is *not* part of the
extension: `store-assets/icon128-store.png`, the cream mark over a drop shadow,
for the Chrome Web Store listing page — see `build_store_icon` — and the
Android app's adaptive launcher icon under `Android/app/src/main/res/` — see
`ANDROID_DENSITIES`. Do not edit the
PNGs by hand — change this script and re-run it:

    python tools/build_icons.py

It lives outside extension/ on purpose — everything under extension/icons/ is
recursed into the published zip, and a stray .py has no business shipping to the
Chrome Web Store.

## Why the small sizes are built differently

The source art is a 1024px canvas of 27px-wide line strokes with no anti-
aliasing at all — every pixel is either clear or opaque. Scaled straight down, a
27px stroke lands at half a pixel inside a 16px icon, so no filter can render it
as anything but a grey haze; an earlier build tried to rescue that with a gamma
boost on the resampled alpha, which just made the haze brighter. Two things fix
it properly, and both only kick in at the sizes that need them:

* **Strokes are thickened at source resolution, before the downsample.** Each
  size declares the stroke width it wants in *target* pixels; `_render_mark`
  dilates the mask by whatever that works out to upstream. Anti-aliasing is
  then real coverage rather than a curve applied after the fact.
* **The four interior text lines are dropped below 32px.** They are 29px tall
  at source — under half a pixel at 16 — and no amount of thickening makes four
  of them legible across 15px. The book outline, the divider, the three
  speech-bubble dots and the tail survive, which is the mark's silhouette.

Downsampling uses BOX rather than LANCZOS: for a binary mask BOX is exact area
coverage, which is the definition of a correctly anti-aliased edge, and it has
no ringing to leave halos around a 1px stroke.

Pillow is the only dependency, deliberately — the connected-component labelling,
the stroke measurement and the dilation are all in this file rather than an
excuse to add numpy and scipy to a repo whose Python deps ship to a deploy.
"""

import os
from collections import Counter

from PIL import Image, ImageChops, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, ".."))
SRC = os.path.join(REPO, "attached_assets", "kazura-book-logo-cream.png")
OUT_DIR = os.path.join(REPO, "extension", "icons")
STORE_DIR = os.path.join(REPO, "store-assets")
# The desktop companion's icons: three .ico files, one mark in two inks. See
# DESKTOP_ICOS and build_desktop_ico for which file lands on which surface.
#
# Both live UNDER src/ rather than in a build/ directory, and that is
# load-bearing: electron-builder packages `src/**/*` into the asar, while
# `directories.buildResources` is only read at packaging time and never ends up
# inside the app. An icon kept there would give a correct installer and an
# empty tray icon at runtime.
DESKTOP_ASSET_DIR = os.path.join(REPO, "desktop", "src", "assets")
ANDROID_RES_DIR = os.path.join(REPO, "Android", "app", "src", "main", "res")

CREAM = (247, 244, 238)  # Logos/Cream_F7F4EE.png
BLACK = (0, 0, 0)  # Logos/logo-black.png
WHITE = (255, 255, 255)  # Logos/logo-white.png

# The inks for extension/icons/: the TwoTone mark (Logos/TwoTone.png), black
# line work over a cream fill of everything the outline encloses. These four
# are the only surfaces the brand mark lands on without knowing what is behind
# it. Chrome's toolbar is #F1F3F4 in light mode and #292A2D in dark, and
# chrome://extensions draws the 48 and 128 on a white card. A single ink cannot
# carry both (cream alone is 1.01:1 on the light toolbar, black alone vanishes
# into the dark one), but two can: on a light ground the black lines read, on a
# dark one the cream fill gives the mark its silhouette and the black lines
# read against the cream. Chrome offers no light/dark icon pair in the
# manifest, so the pair of inks lives inside the one icon.
#
# This replaced a single mid-green ink (hsl(110,24%,46%), --sidebar-primary).
# Everywhere else the mark is still bare cream — the popup app bar, the player
# splash, the site header, the splash page — because the surface behind it is
# one we draw ourselves, and dark. The toolbar is not ours.
ICON_INK = BLACK
ICON_FILL = CREAM

# The store listing icon's drop shadow. The Chrome Web Store renders a listing
# icon on white, where cream ink is a 1.04:1 contrast ratio and simply is not
# there; a shadow gives every stroke an edge without putting a tile back or
# changing the ink. Near-black green rather than black so it reads as part of
# the brand's world, and only a 1px offset — anything more smears across the
# interior lines, which sit 3px apart at this size.
SHADOW = (23, 37, 26)
SHADOW_OFFSET = (0, 1)
SHADOW_BLUR = 3.0
SHADOW_OPACITY = 0.85

# Per size: the share of the square canvas the mark may occupy, the stroke width
# in target pixels to thicken to, and whether the interior text lines survive.
# A stroke target of None means "leave the art alone" — at 48 and 128 the source
# strokes already land above a pixel.
#
# 128 is the Chrome Web Store listing icon, and the store asks for the mark
# inside 96 of those 128 pixels with the rest left transparent. The toolbar
# sizes have no such rule and want every pixel they can get.
PLAN = {
    16: dict(logo=0.90, stroke=1.15, text_lines=False),
    32: dict(logo=0.90, stroke=1.10, text_lines=True),
    48: dict(logo=0.90, stroke=None, text_lines=True),
    128: dict(logo=96 / 128, stroke=None, text_lines=True),
}


def _dilate(mask, radius):
    """Grow a mask by `radius` pixels, as two separable passes.

    A square kernel rather than a disk: at these downsample ratios (a 16px icon
    is a 55:1 reduction) the difference is far under a pixel, and separable
    max-of-shifted-copies stays in Pillow's C loops, where a rank filter at
    radius 20 would not. `ImageChops.offset` wraps, so the work happens on a
    canvas padded by the radius — otherwise ink shifted off one edge would
    reappear against the other. The caller crops to the result's bounding box,
    so the padding costs nothing.
    """
    padded = Image.new("L", (mask.width + 2 * radius, mask.height + 2 * radius), 0)
    padded.paste(mask, (radius, radius))
    for dx, dy in ((1, 0), (0, 1)):
        grown = padded
        for step in range(1, radius + 1):
            grown = ImageChops.lighter(
                grown, ImageChops.offset(padded, dx * step, dy * step)
            )
            grown = ImageChops.lighter(
                grown, ImageChops.offset(padded, -dx * step, -dy * step)
            )
        padded = grown
    return padded


def _components(ink, width, height):
    """Label 4-connected regions of ink in a row-major byte string.

    Returns `(labels, boxes)`: one root label per pixel, and a
    root -> [pixel count, x0, y0, x1, y1] map.

    Scanline union-find rather than a flood fill per pixel: the source is a
    megapixel canvas and this has to stay a script someone runs without noticing.
    """
    parent = {}

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[max(ra, rb)] = min(ra, rb)

    labels = [0] * (width * height)
    next_label = 1
    for y in range(height):
        row = y * width
        for x in range(width):
            if not ink[row + x]:
                continue
            left = labels[row + x - 1] if x else 0
            up = labels[row + x - width] if y else 0
            if left and up:
                labels[row + x] = min(left, up)
                union(left, up)
            elif left or up:
                labels[row + x] = left or up
            else:
                labels[row + x] = parent[next_label] = next_label
                next_label += 1

    boxes = {}
    for y in range(height):
        row = y * width
        for x in range(width):
            label = labels[row + x]
            if not label:
                continue
            root = find(label)
            labels[row + x] = root
            box = boxes.get(root)
            if box is None:
                boxes[root] = [1, x, y, x, y]
            else:
                box[0] += 1
                box[1] = min(box[1], x)
                box[3] = max(box[3], x)
                box[4] = max(box[4], y)
    return labels, boxes


def _stroke_width(labels, root, width, height):
    """The art's line weight, as the most common run length of ink.

    Runs along a stroke vary with the shape; runs across it are all the pen
    width, so that width is by far the commonest value in the histogram. Measured
    rather than assumed, so re-exported source art stays honest.
    """
    runs = Counter()
    for major, minor, index in (
        (height, width, lambda a, b: a * width + b),
        (width, height, lambda a, b: b * width + a),
    ):
        for a in range(major):
            run = 0
            for b in range(minor):
                if labels[index(a, b)] == root:
                    run += 1
                elif run:
                    runs[run] += 1
                    run = 0
            if run:
                runs[run] += 1
    return runs.most_common(1)[0][0]


def split_art(path):
    """Separate the source art into its silhouette and its interior detail.

    The mark is eight disconnected pieces of ink: one big outline carrying the
    book, the divider, the speech bubble and its tail, plus four text lines and
    three dots floating inside it. They are told apart by shape rather than by
    label order, so a re-exported source cannot silently reorder them: the
    outline is far and away the largest, a text line is a flat bar (wide and
    short), a dot is round.

    Returns (outline | dots, text lines, source stroke width in px) as two "L"
    masks and an int.
    """
    art = Image.open(path).convert("RGBA").getchannel("A")
    width, height = art.size
    ink = art.tobytes()  # one byte per pixel in "L" mode; non-zero is ink
    labels, boxes = _components(ink, width, height)

    outline = max(boxes, key=lambda root: boxes[root][0])
    text_roots = set()
    for root, (_, x0, y0, x1, y1) in boxes.items():
        if root != outline and (x1 - x0 + 1) / (y1 - y0 + 1) > 3:
            text_roots.add(root)

    core_roots = set(boxes) - text_roots
    core = Image.new("L", art.size, 0)
    lines = Image.new("L", art.size, 0)
    core.putdata([255 if label in core_roots else 0 for label in labels])
    lines.putdata([255 if label in text_roots else 0 for label in labels])
    return core, lines, _stroke_width(labels, outline, width, height)


def _render_mark(mask, stroke, box, target_stroke):
    """Downsample a binary mask into an anti-aliased alpha stencil.

    `box` is the longest edge the mark may occupy, and it is honoured *after*
    thickening — dilating the art grows its bounding box, so a scale derived
    from the original would push a 16px mark out past its own canvas edge.
    Growth and scale are therefore solved together, converging in a couple of
    passes since each only nudges the other.
    """

    def extent(m):
        x0, y0, x1, y1 = m.getbbox()
        return max(x1 - x0, y1 - y0)

    grown = mask
    scale = box / extent(mask)
    if target_stroke is not None:
        for _ in range(4):
            radius = int(round((target_stroke / scale - stroke) / 2))
            grown = _dilate(mask, radius) if radius > 0 else mask
            scale = box / extent(grown)

    art = grown.crop(grown.getbbox())
    size = (max(1, round(art.width * scale)), max(1, round(art.height * scale)))
    return art.resize(size, Image.BOX)


def _tint(stencil, ink=CREAM):
    mark = Image.new("RGBA", stencil.size, ink + (0,))
    mark.putalpha(stencil)
    return mark


def _silhouette(mask):
    """The mask with everything its outline encloses filled in.

    Flood the outside from a corner of a canvas padded by one pixel (so the
    corner is guaranteed to be outside), and keep whatever the flood did not
    reach. Its bounding box is the outline's, and dilating it grows the outer
    edge exactly as dilating the outline does, so `_render_mark` lands both on
    the same scale and the same pixels.
    """
    padded = Image.new("L", (mask.width + 2, mask.height + 2), 0)
    padded.paste(mask.point(lambda v: 255 if v else 0), (1, 1))
    ImageDraw.floodfill(padded, (0, 0), 128)
    filled = padded.point(lambda v: 0 if v == 128 else 255)
    return filled.crop((1, 1, mask.width + 1, mask.height + 1))


def build(size, core, text_lines, stroke, plan=None, ink=ICON_INK, fill=ICON_FILL):
    """One icon: the mark in `ink`, centred on a transparent square, with the
    inside of its outline painted `fill` (None for the bare line work).

    The defaults are the extension's TwoTone icon. `plan` defaults to this
    size's entry in PLAN. It is passed explicitly for the .ico, which needs
    sizes PLAN has no entry for.
    """
    plan = plan or PLAN[size]
    mask = ImageChops.lighter(core, text_lines) if plan["text_lines"] else core
    stencil = _render_mark(mask, stroke, size * plan["logo"], plan["stroke"])
    offset = ((size - stencil.width) // 2, (size - stencil.height) // 2)

    icon = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    if fill is not None:
        solid = _render_mark(
            _silhouette(core), stroke, size * plan["logo"], plan["stroke"]
        )
        assert solid.size == stencil.size, (solid.size, stencil.size)
        icon.alpha_composite(_tint(solid, fill), offset)
    icon.alpha_composite(_tint(stencil, ink), offset)
    return icon


def build_mark(core, text_lines, stroke, size=128):
    """The mark cropped to its own ink, for surfaces that place it themselves.

    The popup's app bar and the player splash draw the brand tile in CSS from
    the site's own gradient and radius tokens, so they want the art with no
    canvas padding of its own. 128px is 4x the largest place it is used (a 24px
    box inside a 36px tile), which covers any display scaling — so it keeps the
    full detail and needs no stroke thickening.
    """
    stencil = _render_mark(
        ImageChops.lighter(core, text_lines), stroke, size, None
    )
    return _tint(stencil)


# The Windows .ico for desktop/. Same two rules PLAN encodes, applied to the
# sizes Windows asks for: below 32px the four interior text lines cannot resolve
# and are dropped, and the remaining strokes are thickened at source resolution
# before the reduction. 24 is in the list because Windows draws it in the
# Alt-Tab switcher and in small-icon Explorer views; 256 because the Start menu
# and the large-icon views scale from it.
#
# 128 takes 90% of its canvas here rather than the store's 96/128: that rule is
# the Chrome Web Store's listing requirement and has nothing to do with a
# taskbar.
ICO_PLAN = {
    16: dict(logo=0.90, stroke=1.15, text_lines=False),
    24: dict(logo=0.90, stroke=1.10, text_lines=False),
    32: dict(logo=0.90, stroke=1.10, text_lines=True),
    48: dict(logo=0.90, stroke=None, text_lines=True),
    64: dict(logo=0.90, stroke=None, text_lines=True),
    128: dict(logo=0.90, stroke=None, text_lines=True),
    256: dict(logo=0.90, stroke=None, text_lines=True),
}


# The three desktop .ico files and their (ink, fill) — all three the TwoTone
# mark, the same as extension/icons/.
#
# A Windows taskbar is near-black under a dark theme and near-white under a
# light one. A bare ink cannot clear both, which is why `app-icon.js` reads the
# taskbar's theme and swaps between `app-dark.ico` and `app-light.ico` (named
# for the surface they sit on). The TwoTone mark clears both by itself — black
# lines on a light taskbar, a cream silhouette on a dark one — so the two files
# are now the same image and the swap is a no-op kept only so either file can
# diverge again without touching the app. `app.ico` is the static one baked
# into the .exe, the installer and the Start-menu shortcut.
DESKTOP_ICOS = {
    "app.ico": (ICON_INK, ICON_FILL),
    "app-light.ico": (ICON_INK, ICON_FILL),
    "app-dark.ico": (ICON_INK, ICON_FILL),
}


def build_desktop_ico(core, text_lines, stroke, ink, fill):
    """One desktop .ico in `ink` over `fill`, one rendered image per size.

    Every size is built from the source art rather than resampled out of the
    largest one. Pillow's ICO writer will happily downscale a single 256px
    image to fill the smaller entries, and that is precisely the straight
    downsample this module exists to avoid — a 27px source stroke reduced to
    16px lands on half a pixel and renders as grey haze.
    """
    return [
        build(size, core, text_lines, stroke, plan, ink=ink, fill=fill)
        for size, plan in sorted(ICO_PLAN.items())
    ]


# The Android launcher icon is an adaptive icon: a 108dp canvas the launcher
# masks to its own shape, of which only the centre 66dp circle is guaranteed to
# show. These are that canvas at each density. The plate behind it is the
# brand cream (`ic_launcher_background` in res/values/colors.xml), so the
# foreground is the TwoTone mark like every other icon the app ships — the
# black line work carries it on the cream plate, and the cream fill is what
# keeps it whole if a launcher ever draws the foreground without the plate.
#
# 0.46 of the canvas keeps the mark's corners inside the 66dp safe circle. At
# the smallest density that is a 50px mark — PLAN's 48px regime, full detail
# with no thickening.
#
# The monochrome layer is the bare line work: Android 13+ tints it to the
# user's theme and uses only its alpha.
ANDROID_DENSITIES = {
    "mdpi": 108,
    "hdpi": 162,
    "xhdpi": 216,
    "xxhdpi": 324,
    "xxxhdpi": 432,
}
ANDROID_PLAN = dict(logo=0.46, stroke=None, text_lines=True)


def build_store_icon(core, text_lines, stroke, size=128):
    """The listing icon: the cream mark, over its own drop shadow.

    Bare cream here rather than the TwoTone mark, because the store page is the one light
    surface where the mark is presented large — at 96px a shadow can carry it,
    which a 16px toolbar icon cannot. It is not in extension/icons/ because it
    is uploaded in the developer dashboard, not packaged in the zip.
    """
    stencil = _render_mark(
        ImageChops.lighter(core, text_lines), stroke, size * PLAN[128]["logo"], None
    )
    left, top = (size - stencil.width) // 2, (size - stencil.height) // 2

    alpha = Image.new("L", (size, size), 0)
    alpha.paste(
        stencil.point(lambda a: round(a * SHADOW_OPACITY)),
        (left + SHADOW_OFFSET[0], top + SHADOW_OFFSET[1]),
    )
    icon = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    icon.paste(
        Image.new("RGBA", (size, size), SHADOW + (255,)),
        (0, 0),
        alpha.filter(ImageFilter.GaussianBlur(SHADOW_BLUR)),
    )
    icon.alpha_composite(_tint(stencil), (left, top))
    return icon


def main():
    core, text_lines, stroke = split_art(SRC)
    print(f"source strokes measured at {stroke}px")
    for size in sorted(PLAN):
        out = os.path.join(OUT_DIR, f"icon{size}.png")
        build(size, core, text_lines, stroke).save(out, "PNG", optimize=True)
        detail = "full detail" if PLAN[size]["text_lines"] else "outline + dots"
        print(f"wrote {out} ({detail})")

    out = os.path.join(OUT_DIR, "logo-cream.png")
    build_mark(core, text_lines, stroke).save(out, "PNG", optimize=True)
    print(f"wrote {out}")

    os.makedirs(DESKTOP_ASSET_DIR, exist_ok=True)
    for name, (ink, fill) in DESKTOP_ICOS.items():
        out = os.path.join(DESKTOP_ASSET_DIR, name)
        images = build_desktop_ico(core, text_lines, stroke, ink, fill)
        # append_images carries the other sizes; `sizes` names every entry that
        # ends up in the file. The largest image is the one save() is called on.
        images[-1].save(
            out,
            format="ICO",
            sizes=[(size, size) for size in sorted(ICO_PLAN)],
            append_images=images[:-1],
        )
        shade = "TwoTone" if fill else ("white" if ink == WHITE else "black")
        print(f"wrote {out} ({', '.join(str(s) for s in sorted(ICO_PLAN))}px, {shade})")

    for density, size in ANDROID_DENSITIES.items():
        folder = os.path.join(ANDROID_RES_DIR, f"mipmap-{density}")
        os.makedirs(folder, exist_ok=True)
        out = os.path.join(folder, "ic_launcher_foreground.png")
        build(size, core, text_lines, stroke, ANDROID_PLAN).save(out, "PNG", optimize=True)
        out = os.path.join(folder, "ic_launcher_monochrome.png")
        build(size, core, text_lines, stroke, ANDROID_PLAN, fill=None).save(out, "PNG", optimize=True)
        print(f"wrote {folder}/ic_launcher_{{foreground,monochrome}}.png ({size}px)")

    os.makedirs(STORE_DIR, exist_ok=True)
    out = os.path.join(STORE_DIR, "icon128-store.png")
    build_store_icon(core, text_lines, stroke).save(out, "PNG", optimize=True)
    print(f"wrote {out} (drop shadow, for the white listing page)")


if __name__ == "__main__":
    main()
