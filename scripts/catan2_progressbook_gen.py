import os
from PIL import Image, ImageDraw, ImageFont

OUTPUT_ROOT = os.curdir

def get_font(font_size):
    """
    Attempts to load standard system fonts for high-quality text rendering.
    Falls back to the default PIL font if none are found.
    """
    font_names = [
        "/usr/share/fonts/GoogleSans-Regular.ttf", # Standard environment font
        "DejaVuSans.ttf", "DejaVuSans-Bold.ttf",
        "arial.ttf", "Arial.ttf",
        "Helvetica.ttf", "Helvetica"
    ]
    for name in font_names:
        try:
            return ImageFont.truetype(name, font_size)
        except:
            continue
    return ImageFont.load_default()

def draw_dice(draw, x, y, size, value):
    """Draws a professional red die with crisp white dots based on the value."""
    radius = int(size * 0.15)
    draw.rounded_rectangle(
        [x, y, x + size, y + size],
        radius=radius,
        fill=(210, 35, 35),
        outline=(150, 20, 20),
        width=1
    )
    
    dot_radius = int(size * 0.08)
    cx, cy = x + size / 2, y + size / 2
    
    dots = []
    if value in [1, 3, 5]:
        dots.append((cx, cy))
    if value in [2, 3, 4, 5, 6]:
        dots.append((x + size * 0.25, y + size * 0.25))
        dots.append((x + size * 0.75, y + size * 0.75))
    if value in [4, 5, 6]:
        dots.append((x + size * 0.75, y + size * 0.25))
        dots.append((x + size * 0.25, y + size * 0.75))
    if value == 6:
        dots.append((x + size * 0.25, cy))
        dots.append((x + size * 0.75, cy))
        
    for dx, dy in dots:
        draw.ellipse([dx - dot_radius, dy - dot_radius, dx + dot_radius, dy + dot_radius], fill=(255, 255, 255))

def draw_realistic_coin(draw, cx, cy, r):
    """Procedurally draws a beautifully detailed 3D silver coin (Politics)."""
    # Outer coin shadow & rim
    draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(100, 100, 105), outline=(55, 55, 60), width=2)
    draw.ellipse([cx - int(r*0.95), cy - int(r*0.95), cx + int(r*0.95), cy + int(r*0.95)], fill=(160, 160, 165))
    
    # Inner metallic groove shadow & core
    draw.ellipse([cx - int(r*0.8), cy - int(r*0.8), cx + int(r*0.8), cy + int(r*0.8)], fill=(110, 110, 115), outline=(90, 90, 95), width=1)
    draw.ellipse([cx - int(r*0.75), cy - int(r*0.75), cx + int(r*0.75), cy + int(r*0.75)], fill=(145, 145, 150))
    
    # 3D Highlight & Shadow Arcs
    draw.arc([cx - int(r*0.85), cy - int(r*0.85), cx + int(r*0.85), cy + int(r*0.85)], 180, 270, fill=(240, 240, 245), width=2)
    draw.arc([cx - int(r*0.85), cy - int(r*0.85), cx + int(r*0.85), cy + int(r*0.85)], 0, 90, fill=(70, 70, 75), width=2)
    
    # Inner emblem design
    inner_r = int(r * 0.35)
    draw.ellipse([cx - inner_r, cy - inner_r, cx + inner_r, cy + inner_r], fill=(130, 130, 135), outline=(100, 100, 105), width=1)
    draw.line([(cx, cy - int(inner_r*0.7)), (cx, cy + int(inner_r*0.7))], fill=(165, 165, 170), width=1)
    draw.line([(cx - int(inner_r*0.7), cy), (cx + int(inner_r*0.7), cy)], fill=(165, 165, 170), width=1)

def draw_realistic_book(draw, cx, cy, r):
    """Procedurally draws a highly detailed cream-colored book with pages (Science)."""
    w = int(r * 1.3)
    h = int(r * 1.6)
    
    # Draw bottom shadow
    draw.rounded_rectangle([cx - w//2 + 2, cy - h//2 + 2, cx + w//2 + 2, cy + h//2 + 2], radius=3, fill=(180, 175, 150))
    # Main book face
    draw.rounded_rectangle([cx - w//2, cy - h//2, cx + w//2, cy + h//2], radius=3, fill=(245, 242, 225), outline=(130, 125, 100), width=1)
    # Book spine (red accent)
    draw.line([(cx - w//2 + int(w*0.15), cy - h//2), (cx - w//2 + int(w*0.15), cy + h//2)], fill=(150, 40, 40), width=3)
    # Horizontal page lines on face
    for offset in range(-int(h*0.3), int(h*0.4), int(h*0.18)):
        line_y = cy + offset
        draw.line([(cx - w//2 + int(w*0.30), line_y), (cx + w//2 - int(w*0.15), line_y)], fill=(180, 175, 160), width=1)

def draw_beautiful_fabric(draw, cx, cy, r):
    """Draw a shaded fabric bolt with a loose, folded tail."""
    w = int(r * 1.5)
    h = int(r * 0.9)
    
    left = cx - w//2
    right = cx + w//2
    top = cy - h//2
    bottom = cy + h//2
    
    # Soft underside shadow
    draw.ellipse([left - 3, top - 1, left + h//2 + 3, bottom + 3], fill=(111, 77, 42))
    draw.rectangle([left, top + 1, right, bottom + 3], fill=(111, 77, 42))
    
    # Main cylinder body of fabric
    draw.rectangle([left, top, right, bottom], fill=(208, 151, 81))
    draw.polygon(
        [(left, top + 2), (right - h // 5, top + 2),
         (right - h // 5, top + int(h * 0.24)), (left, top + int(h * 0.42))],
        fill=(238, 195, 126)
    )
    for fold in (0.32, 0.58, 0.79):
        fold_x = left + int(w * fold)
        draw.line([(fold_x, top + 2), (fold_x - int(h * 0.08), bottom - 2)], fill=(176, 119, 58), width=1)
    
    # Draped loose fabric tail hanging from the bottom
    tail_points = [
        (left, bottom),
        (left + int(w*0.2), bottom + int(h*0.35)),
        (left + int(w*0.8), bottom + int(h*0.4)),
        (right - int(w*0.1), bottom),
    ]
    draw.polygon(tail_points, fill=(229, 183, 111))
    draw.line(
        [(left + int(w * 0.24), bottom + 1), (left + int(w * 0.32), bottom + int(h * 0.34)),
         (left + int(w * 0.48), bottom + int(h * 0.38))],
        fill=(248, 211, 151), width=1
    )
    draw.line(
        [(left + int(w * 0.57), bottom + int(h * 0.38)), (left + int(w * 0.73), bottom + int(h * 0.34)),
         (right - int(w * 0.12), bottom)],
        fill=(181, 127, 66), width=1
    )
    draw.line([(left, bottom), (left + int(w*0.2), bottom + int(h*0.35)), 
               (left + int(w*0.8), bottom + int(h*0.4)), (right - int(w*0.1), bottom)], 
              fill=(145, 110, 50), width=1)
    
    # Left wound spiral face of the roll
    draw.ellipse([left - h//4, top, left + h//4, bottom], fill=(225, 177, 108), outline=(133, 87, 43), width=1)
    draw.ellipse([left - h//8, top + h//5, left + h//8, bottom - h//5], outline=(164, 111, 58), width=1)
    draw.arc([left - h//6, top + int(h*0.1), left + h//6, bottom - int(h*0.1)], 0, 270, fill=(149, 97, 49), width=1)
    draw.arc([left - h//10, top + int(h*0.25), left + h//10, bottom - int(h*0.25)], 90, 360, fill=(149, 97, 49), width=1)
    
    # Right end cap curve
    draw.arc([right - h//4, top, right + h//4, bottom], -90, 90, fill=(145, 110, 50), width=1)
    
    # Shading crease and soft horizontal highlight lines
    draw.line([(left + h//8, top + int(h*0.15)), (right - h//8, top + int(h*0.15))], fill=(245, 215, 170), width=2)
    draw.line([(left + h//8, top + int(h*0.65)), (right - h//8, top + int(h*0.65))], fill=(175, 135, 75), width=2)

def draw_items_uniform_bg(img, draw, x, y, box_w, box_h, item_count, bg_color, item_type, font_size_number):
    """Draws items (coins/books/cloth bolts) directly over the uniform background."""
    draw.rectangle([x, y, x + box_w, y + box_h], fill=bg_color)
    if item_count <= 0:
        return
        
    item_size = int(box_h * 0.55)
    start_cx = x + int(box_w * 0.18)
    cy = y + box_h // 2
    step = int(item_size * 0.45)
    
    for i in range(item_count):
        cx = start_cx + i * step
        if item_type == "coin":
            draw_realistic_coin(draw, cx, cy, item_size // 2)
        elif item_type == "book":
            book_size = item_size * 2 + 8
            book = Image.new("RGBA", (book_size, book_size), (0, 0, 0, 0))
            draw_realistic_book(ImageDraw.Draw(book), book_size // 2, book_size // 2, item_size // 2)
            book = book.rotate(30, resample=Image.Resampling.BICUBIC, expand=True)
            img.paste(book, (cx - book.width // 2, cy - book.height // 2), book)
        elif item_type == "cloth":
            cloth_size = item_size * 2 + 8
            cloth = Image.new("RGBA", (cloth_size, cloth_size), (0, 0, 0, 0))
            draw_beautiful_fabric(ImageDraw.Draw(cloth), cloth_size // 2, cloth_size // 2, item_size // 2)
            cloth = cloth.rotate(30, resample=Image.Resampling.BICUBIC, expand=True)
            img.paste(cloth, (cx - cloth.width // 2, cy - cloth.height // 2), cloth)
            
    font_num = get_font(font_size_number)
    num_str = str(item_count)
    draw.text((x + box_w - int(box_w * 0.14) + 2, y + box_h - int(box_h * 0.58) + 2), num_str, fill=(30, 30, 40), font=font_num)
    draw.text((x + box_w - int(box_w * 0.14), y + box_h - int(box_h * 0.58)), num_str, fill=(255, 255, 255), font=font_num)

def create_card_image(
    width=800,
    height=450,
    bg_color=(124, 127, 143),
    border_color=(180, 183, 195),
    outer_border_color=(20, 20, 20),
    outer_border_width=4,
    inner_border_width=2,
    
    # Text configs
    header_text="Building/Politics",
    left_text="",
    right_text="",
    
    # Custom Dynamic Row Heights (Ratios must sum to < 1.0)
    header_row_ratio=0.18,
    bottom_row_ratio=0.30,
    
    # Per-Box Custom Font Sizes
    font_size_header=42,
    font_size_left_body=32,
    font_size_right_title=38,
    font_size_cost_number=100,
    
    # Item configuration
    item_count=0,
    item_type="coin", # Supports "coin", "book", "cloth"
    
    # Dice configuration
    dice_values=[],
    
    # Cathedral Icon Plate Color
    cathedral_color=(0, 90, 180),
    
    filename="output_card.webp"
):
    # Calculate row heights dynamically
    header_height = int(height * header_row_ratio)
    bottom_height = int(height * bottom_row_ratio)
    original_middle_height = height - header_height - bottom_height
    middle_height = int(original_middle_height * 0.8)
    height = header_height + middle_height + bottom_height

    img = Image.new("RGB", (width, height), bg_color)
    draw = ImageDraw.Draw(img)
    draw.rectangle([0, 0, width-1, height-1], outline=outer_border_color, width=outer_border_width)

    middle_split_x = int(width * 0.50)
    
    # Grid lines
    draw.line([(0, header_height), (width, header_height)], fill=border_color, width=inner_border_width)
    draw.line([(0, height - bottom_height), (width, height - bottom_height)], fill=border_color, width=inner_border_width)
    draw.line([(middle_split_x, header_height), (middle_split_x, height - bottom_height)], fill=border_color, width=inner_border_width)
    
    font_header = get_font(font_size_header)
    font_body = get_font(font_size_left_body)
    font_title = get_font(font_size_right_title)
    
    # 1. Header Text (Centered)
    try:
        w_header = draw.textlength(header_text, font=font_header)
    except AttributeError:
        w_header = len(header_text) * (font_size_header // 2)
    draw.text(((width - w_header) // 2, (header_height - int(font_size_header * 1.2)) // 2), header_text, fill=(255, 255, 255), font=font_header)
    
    # 2. Left Column Text (wrapped nicely)
    if left_text:
        lines = left_text.split('\n')
        line_height = int(font_size_left_body * 1.25)
        y_text = header_height + (middle_height - len(lines) * line_height) // 2
        for idx, line in enumerate(lines):
            draw.text((30, y_text + idx * line_height), line, fill=(255, 255, 255), font=font_body)
            
    # 3. Right Column Title
    if right_text:
        draw.text((middle_split_x + 30, header_height + 15), right_text, fill=(255, 255, 255), font=font_title)
        
    # 4. Right Column Items (Coins, Books, or Fabric Rolls)
    if item_count > 0 or "Highest" not in right_text:
        coin_box_w = int(width * 0.38)
        coin_box_h = int(original_middle_height * 0.55)
        coin_box_x = middle_split_x + (width - middle_split_x - coin_box_w) // 2
        coin_box_y = header_height + int(middle_height * 0.38)
        draw_items_uniform_bg(img, draw, coin_box_x, coin_box_y, coin_box_w, coin_box_h, item_count, bg_color, item_type, font_size_cost_number)
        
    # 5. Bottom Left Cathedral Icon
    icon_w = int(bottom_height * 0.65)
    icon_h = icon_w
    icon_x = 30
    icon_y = height - bottom_height + (bottom_height - icon_h) // 2
    
    draw.rounded_rectangle([icon_x, icon_y, icon_x + icon_w, icon_y + icon_h], radius=4, fill=(255, 255, 255), outline=(218, 165, 32), width=1)
    draw.rectangle([icon_x + int(icon_w*0.2), icon_y + int(icon_h*0.4), icon_x + int(icon_w*0.8), icon_y + int(icon_h*0.85)], fill=cathedral_color)
    draw.rectangle([icon_x + int(icon_w*0.25), icon_y + int(icon_h*0.15), icon_x + int(icon_w*0.45), icon_y + int(icon_h*0.4)], fill=cathedral_color)
    draw.rectangle([icon_x + int(icon_w*0.55), icon_y + int(icon_h*0.15), icon_x + int(icon_w*0.75), icon_y + int(icon_h*0.4)], fill=cathedral_color)
    draw.polygon([(icon_x + int(icon_w*0.25), icon_y + int(icon_h*0.15)), (icon_x + int(icon_w*0.35), icon_y + int(icon_h*0.05)), (icon_x + int(icon_w*0.45), icon_y + int(icon_h*0.15))], fill=cathedral_color)
    draw.polygon([(icon_x + int(icon_w*0.55), icon_y + int(icon_h*0.15)), (icon_x + int(icon_w*0.65), icon_y + int(icon_h*0.05)), (icon_x + int(icon_w*0.75), icon_y + int(icon_h*0.15))], fill=cathedral_color)
    draw.rectangle([icon_x + int(icon_w*0.43), icon_y + int(icon_h*0.65), icon_x + int(icon_w*0.57), icon_y + int(icon_h*0.85)], fill=(255, 255, 255))
    
    # 6. Dice Row
    dice_start_x = icon_x + icon_w + 25
    dice_size = int(bottom_height * 0.65)
    dice_y = height - bottom_height + (bottom_height - dice_size) // 2
    
    for idx, d_val in enumerate(dice_values):
        dx = dice_start_x + idx * (dice_size + 12)
        draw_dice(draw, dx, dice_y, dice_size, d_val)
        
    output_directory = os.path.join(OUTPUT_ROOT, "progressbook")
    os.makedirs(output_directory, exist_ok=True)
    img.save(os.path.join(output_directory, os.path.basename(filename)), "webp")

# --- Loop Pipeline to Generate All 18 Cards ---
if __name__ == "__main__":
    politics_bg = (124, 127, 143)
    science_bg = (46, 150, 48)
    trade_bg = (115, 134, 11)

    politics_levels = [
        {"right": "Townhall", "items": 1, "dice": []},
        {"right": "Church", "items": 2, "dice": [1, 2]},
        {"right": "Fortress", "items": 3, "dice": [1, 2, 3]},
        {"right": "Cathedral", "items": 4, "dice": [1, 2, 3, 4], "left": "You may promote\nstrong knights to\nmighty knights!"},
        {"right": "High Assembly", "items": 5, "dice": [1, 2, 3, 4, 5], "left": "You may promote\nstrong knights to\nmighty knights!"},
        {"right": "Highest Level", "items": 0, "dice": [1, 2, 3, 4, 5, 6], "left": "You may promote\nstrong knights to\nmighty knights!"},
    ]

    science_levels = [
        {"right": "Abbey", "items": 1, "dice": []},
        {"right": "Library", "items": 2, "dice": [1, 2]},
        {"right": "Aqueduct", "items": 3, "dice": [1, 2, 3]},
        {"right": "Theater", "items": 4, "dice": [1, 2, 3, 4], "left": "If not 7 and no\nproduction, you\nget a resource of\nyour choice"},
        {"right": "University", "items": 5, "dice": [1, 2, 3, 4, 5], "left": "If not 7 and no\nproduction, you\nget a resource of\nyour choice"},
        {"right": "Highest Level", "items": 0, "dice": [1, 2, 3, 4, 5, 6], "left": "If not 7 and no\nproduction, you\nget a resource of\nyour choice"},
    ]

    trade_levels = [
        {"right": "Market", "items": 1, "dice": []},
        {"right": "Trading House", "items": 2, "dice": [1, 2]},
        {"right": "Merchant Guild", "items": 3, "dice": [1, 2, 3]},
        {"right": "Bank", "items": 4, "dice": [1, 2, 3, 4], "left": "You may trade\nany commodity\nat the 2:1 rate."},
        {"right": "Great Exchange", "items": 5, "dice": [1, 2, 3, 4, 5], "left": "You may trade\nany commodity\nat the 2:1 rate."},
        {"right": "Highest Level", "items": 0, "dice": [1, 2, 3, 4, 5, 6], "left": "You may trade\nany commodity\nat the 2:1 rate."},
    ]

    # Generate Politics Set
    for idx, lvl in enumerate(politics_levels):
        create_card_image(
            bg_color=politics_bg,
            header_text="Building/Politics",
            left_text=lvl.get("left", ""),
            right_text=lvl["right"],
            item_count=lvl["items"],
            item_type="coin",
            dice_values=lvl["dice"],
            cathedral_color=(0, 90, 180),
            filename=f"politics{idx}.webp"
        )

    # Generate Science Set
    for idx, lvl in enumerate(science_levels):
        create_card_image(
            bg_color=science_bg,
            border_color=(180, 220, 180),
            header_text="Building/Science",
            left_text=lvl.get("left", ""),
            right_text=lvl["right"],
            item_count=lvl["items"],
            item_type="book",
            dice_values=lvl["dice"],
            cathedral_color=(12, 125, 68),
            filename=f"science{idx}.webp"
        )

    # Generate Trade Set
    for idx, lvl in enumerate(trade_levels):
        create_card_image(
            bg_color=trade_bg,
            border_color=(185, 200, 100),
            header_text="Building/trade",
            left_text=lvl.get("left", ""),
            right_text=lvl["right"],
            item_count=lvl["items"],
            item_type="cloth",
            dice_values=lvl["dice"],
            cathedral_color=(218, 165, 32),
            filename=f"trade{idx}.webp"
        )
