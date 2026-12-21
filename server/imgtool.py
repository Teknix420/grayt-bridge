"""Resize a generated image in place. Usage: imgtool.py <file> <WxH> <cover|contain|stretch>

cover   - scale to fill WxH, centre-crop the overflow (default)
contain - scale to fit inside WxH, pad with the image's corner colour
stretch - resize to exactly WxH
"""
import sys
from PIL import Image, ImageOps

if len(sys.argv) > 1 and sys.argv[1] == "--check":
    print("Pillow " + Image.__version__ if hasattr(Image, "__version__") else "Pillow ok")
    sys.exit(0)

path, size, fit = sys.argv[1], sys.argv[2], (sys.argv[3] if len(sys.argv) > 3 else "cover")
w, h = (int(v) for v in size.lower().split("x"))
img = Image.open(path)
img.load()
mode = "RGBA" if img.mode in ("RGBA", "LA", "P") else "RGB"
img = img.convert(mode)
if fit == "stretch":
    out = img.resize((w, h), Image.LANCZOS)
elif fit == "contain":
    out = ImageOps.pad(img, (w, h), Image.LANCZOS, color=img.getpixel((0, 0)))
else:
    out = ImageOps.fit(img, (w, h), Image.LANCZOS)
out.save(path)
print(f"{img.width}x{img.height} -> {w}x{h} ({fit})")
