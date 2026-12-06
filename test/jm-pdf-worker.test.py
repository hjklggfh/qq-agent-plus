"""Regression for JM PDF generation under a bounded memory budget."""

import io
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image


WORKER = Path(__file__).resolve().parents[1] / "src/features/jm-suomingor/jm_worker.py"
sys.path.insert(0, str(WORKER.parent))
import jm_worker  # noqa: E402


def scramble_image(img, num):
    if num <= 0:
        return img
    w, h = img.size
    out = Image.new(img.mode, (w, h))
    over = h % num
    for i in range(num):
        piece = math.floor(h / num)
        y_plain = piece * i + (0 if i == 0 else over)
        y_scrambled = h - (piece * (i + 1)) - over
        if i == 0:
            piece += over
        out.paste(img.crop((0, y_plain, w, y_plain + piece)), (0, y_scrambled, w, y_scrambled + piece))
    return out


def make_top_red_bottom_blue(w=120, h=240):
    img = Image.new("RGB", (w, h), (220, 30, 30))
    for y in range(h // 2, h):
        for x in range(w):
            img.putpixel((x, y), (30, 60, 220))
    return img


def extract_pdf_jpegs(pdf_bytes):
    imgs = []
    for match in re.finditer(rb"/Subtype /Image /Width (\d+) /Height (\d+)[^\n]*\nstream\n", pdf_bytes):
        start = match.end()
        end = pdf_bytes.find(b"\nendstream", start)
        if end != -1:
            imgs.append(pdf_bytes[start:end])
    return imgs


def memory_limit():
    if sys.platform != "linux":
        return None
    import resource
    limit = 384 * 1024 * 1024
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))


def invoke(task):
    result = subprocess.run(
        [sys.executable, str(WORKER)], input=json.dumps(task), text=True,
        capture_output=True, timeout=60,
        preexec_fn=memory_limit if sys.platform == "linux" else None,
        check=False,
    )
    lines = [json.loads(line) for line in result.stdout.splitlines() if line.startswith("{")]
    return result, lines[-1] if lines else None


class JmPdfWorkerTest(unittest.TestCase):
    def test_many_pages_are_written_without_retaining_all_images(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            image = root / "page.jpg"
            # One source page repeated 36 times exercises the old frames[] OOM.
            Image.new("RGB", (1200, 1800), (122, 85, 173)).save(image, quality=90)
            self.assertGreater(image.stat().st_size, 512)
            output = root / "album.pdf"
            result, final = invoke({
                "album_id": "1475771", "output": str(output), "descramble": False,
                "chapters": [{"name": "chapter", "pages": [str(image)] * 36}],
            })
            self.assertEqual(result.returncode, 0, result.stderr or str(final))
            self.assertTrue(final["ok"], final)
            self.assertEqual(final["pagesOk"], 36)
            self.assertTrue(output.read_bytes().startswith(b"%PDF-1.4"))
            self.assertFalse((root / "album.pdf.part").exists())
            try:
                from pypdf import PdfReader
            except ImportError:
                pass
            else:
                self.assertEqual(len(PdfReader(str(output)).pages), 36)

    def test_failed_pages_leave_no_partial_pdf(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            output = root / "bad.pdf"
            result, final = invoke({
                "album_id": "1475771", "output": str(output),
                "chapters": [{"pages": [str(root / "missing.jpg")]}],
            })
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(final["ok"])
            self.assertFalse(output.exists())
            self.assertFalse((root / "bad.pdf.part").exists())

    def test_multi_chapter_descrambles_each_chapter_by_its_own_photo_id(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            ch1_dir = root / "ch1"
            ch2_dir = root / "ch2"
            ch1_dir.mkdir()
            ch2_dir.mkdir()

            # 1485719/00001 -> N=12, 1485720/00001 -> N=4 (intentionally distinct)
            n1 = jm_worker.segmentation_num(220980, "1485719", "00001.png")
            n2 = jm_worker.segmentation_num(220980, "1485720", "00001.png")
            self.assertNotEqual(n1, n2)

            plain = make_top_red_bottom_blue()
            p1 = ch1_dir / "00001.png"
            p2 = ch2_dir / "00001.png"
            scramble_image(plain, n1).save(p1)
            scramble_image(plain, n2).save(p2)

            output = root / "multi.pdf"
            result, final = invoke({
                "album_id": "1485719",
                "scramble_id": 220980,
                "descramble": True,
                "output": str(output),
                "chapters": [
                    {"id": "1485719", "name": "第1话", "pages": [str(p1)]},
                    {"id": "1485720", "name": "第2话", "pages": [str(p2)]},
                ],
            })
            self.assertEqual(result.returncode, 0, result.stderr or str(final))
            self.assertTrue(final["ok"], final)
            self.assertEqual(final["pagesOk"], 2)
            self.assertEqual(final["restored"], 2)

            jpegs = extract_pdf_jpegs(output.read_bytes())
            self.assertEqual(len(jpegs), 2)
            for idx, raw in enumerate(jpegs):
                with Image.open(io.BytesIO(raw)) as restored:
                    top_r, _g, top_b = restored.getpixel((60, 20))
                    bot_r, _g2, bot_b = restored.getpixel((60, 220))
                    self.assertGreater(top_r, 180, f"chapter {idx + 1} top should be red, got {(top_r, top_b)}")
                    self.assertLess(top_b, 80, f"chapter {idx + 1} top should not be blue, got {(top_r, top_b)}")
                    self.assertGreater(bot_b, 180, f"chapter {idx + 1} bottom should be blue, got {(bot_r, bot_b)}")
                    self.assertLess(bot_r, 80, f"chapter {idx + 1} bottom should not be red, got {(bot_r, bot_b)}")


if __name__ == "__main__":
    unittest.main()
