"""Cut static/img/front-page-logo.png into the layers of the animated homepage mascot.

Usage: python3 scripts/split-hero-image.py   (needs Pillow, NumPy, SciPy)

Writes hero-laptop.png, hero-chameleon.png, and hero-chameleon-pupil.png to static/img,
and prints the offsets that src/pages/index.module.css uses to stack them.
"""
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage as ndi

IMG = Path(__file__).resolve().parent.parent / 'static' / 'img'
PUPIL_RADIUS = 62  # dark disc plus its soft edge, in source pixels

im = Image.open(IMG / 'front-page-logo.png')
assert im.mode == 'P', 'expected a paletted PNG'
palette, transparency = im.getpalette(), im.info['transparency']
idx = np.array(im)
rgba = np.array(im.convert('RGBA'))
alpha, rgb = rgba[..., 3], rgba[..., :3].astype(int)
H, W = idx.shape
clear = int(idx[5, 5])       # palette index of the transparent background
white = int(idx[283, 585])   # palette index of the eye white

# The chameleon and the laptop are the only two solid shapes. Faint edge pixels
# go to the nearer shape; specks far from both are dropped.
labels, count = ndi.label(alpha > 64)
assert count == 2, f'expected 2 shapes, found {count}'
chameleon_label, laptop_label = labels[150, 700], labels[500, 300]
to_chameleon = ndi.distance_transform_edt(labels != chameleon_label)
to_laptop = ndi.distance_transform_edt(labels != laptop_label)
near = np.minimum(to_chameleon, to_laptop) <= 6
is_chameleon = to_chameleon <= to_laptop


def layer(mask):
    mask = mask & near
    ys, xs = np.where(mask & (alpha > 0))
    box = (max(xs.min() - 4, 0), max(ys.min() - 4, 0), min(xs.max() + 5, W), min(ys.max() + 5, H))
    return np.where(mask, idx, clear).astype(np.uint8), box


chameleon, chameleon_box = layer(is_chameleon)
laptop, laptop_box = layer(~is_chameleon)

# The pupil becomes its own layer, and eye white fills the hole it leaves.
dark, _ = ndi.label((rgb.max(axis=2) < 90) & (alpha > 200))
ys, xs = np.where(dark == dark[300, 660])
cx, cy = (xs.min() + xs.max()) / 2, (ys.min() + ys.max()) / 2
yy, xx = np.mgrid[0:H, 0:W]
distance = np.hypot(xx - cx, yy - cy)
pupil = np.where(distance <= PUPIL_RADIUS, idx, clear).astype(np.uint8)
pupil_box = (int(cx - PUPIL_RADIUS - 2), int(cy - PUPIL_RADIUS - 2),
             int(cx + PUPIL_RADIUS + 3), int(cy + PUPIL_RADIUS + 3))
chameleon[distance <= PUPIL_RADIUS + 1] = white


def save(pixels, box, name):
    x0, y0, x1, y1 = (int(v) for v in box)
    out = Image.fromarray(pixels[y0:y1, x0:x1], 'P')
    out.putpalette(palette)
    out.save(IMG / name, transparency=transparency, optimize=True)
    print(f'{name}: top {y0 / H * 100:.3f}%  left {x0 / W * 100:.3f}%  width {(x1 - x0) / W * 100:.3f}%')


save(laptop, laptop_box, 'hero-laptop.png')
save(chameleon, chameleon_box, 'hero-chameleon.png')
save(pupil, pupil_box, 'hero-chameleon-pupil.png')
