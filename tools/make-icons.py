"""从原图生成 App 图标：build/icon.png（1024）、build/icon.icns（Mac）、build/icon.ico（Windows）、
src/ui/icon.png（界面左上角用的小图）。
用法：python3 tools/make-icons.py [原图]，默认原图是 多AI聊天备份托盘图标.png。需要 Pillow 和 macOS 自带的 iconutil。
"""
import os, sys, shutil, subprocess, tempfile
from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
src = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, '多AI聊天备份托盘图标.png')

art = Image.open(src).convert('RGB')
# 裁掉四周的白边：只看明显不是白色的地方
diff = ImageChops.difference(art, Image.new('RGB', art.size, (255, 255, 255))).convert('L')
bbox = diff.point(lambda v: 255 if v > 18 else 0).getbbox()
art = art.crop(bbox)

S = 1024
TILE, OFF, RADIUS = 824, 100, 186          # 和 macOS 自带 App 图标一样的尺寸
canvas = Image.new('RGBA', (S, S), (0, 0, 0, 0))

# 底下一层淡淡的阴影
shadow = Image.new('L', (S, S), 0)
ImageDraw.Draw(shadow).rounded_rectangle((OFF, OFF + 10, OFF + TILE, OFF + TILE + 10), RADIUS, fill=70)
shadow = shadow.filter(ImageFilter.GaussianBlur(14))
canvas.paste(Image.new('RGBA', (S, S), (20, 20, 60, 255)), (0, 0), shadow)

# 白色圆角方块
mask = Image.new('L', (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle((OFF, OFF, OFF + TILE - 1, OFF + TILE - 1), RADIUS, fill=255)
canvas.paste(Image.new('RGBA', (S, S), (255, 255, 255, 255)), (0, 0), mask)

# 图案放在方块中间，四周留白
PAD = 70
box = TILE - 2 * PAD
w, h = art.size
k = box / max(w, h)
art = art.resize((round(w * k), round(h * k)), Image.LANCZOS)
x = OFF + (TILE - art.width) // 2
y = OFF + (TILE - art.height) // 2
tile_only = Image.new('RGBA', (S, S), (0, 0, 0, 0))
tile_only.paste(art, (x, y))
canvas = Image.composite(tile_only, canvas, Image.composite(tile_only.split()[3], Image.new('L', (S, S), 0), mask))

build = os.path.join(ROOT, 'build')
canvas.save(os.path.join(build, 'icon.png'))

# Mac：iconutil 把一组尺寸打成 .icns
tmp = tempfile.mkdtemp(prefix='ark-icon-')
iconset = os.path.join(tmp, 'icon.iconset')
os.mkdir(iconset)
for n in (16, 32, 128, 256, 512):
    canvas.resize((n, n), Image.LANCZOS).save(os.path.join(iconset, f'icon_{n}x{n}.png'))
    canvas.resize((n * 2, n * 2), Image.LANCZOS).save(os.path.join(iconset, f'icon_{n}x{n}@2x.png'))
subprocess.run(['iconutil', '-c', 'icns', iconset, '-o', os.path.join(build, 'icon.icns')], check=True)
shutil.rmtree(tmp)

# Windows：.ico 里放多个尺寸。Windows 的图标不用留 macOS 那么宽的透明边，裁到方块本身
win = canvas.crop((OFF - 8, OFF - 8, OFF + TILE + 8, OFF + TILE + 18)).resize((256, 256), Image.LANCZOS)
win.save(os.path.join(build, 'icon.ico'), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])

# 界面左上角
canvas.resize((128, 128), Image.LANCZOS).save(os.path.join(ROOT, 'src', 'ui', 'icon.png'))
print('图标已生成：build/icon.png、build/icon.icns、build/icon.ico、src/ui/icon.png')
