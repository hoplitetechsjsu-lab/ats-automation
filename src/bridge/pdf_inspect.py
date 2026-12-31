#!/usr/bin/env python3
"""Independent PDF inspection for the ATS bridge verifier.

Uses PyMuPDF (fitz), a PDF engine unrelated to the compiler's pdfkit writer and
its regex-based text extractor. Reads one PDF, writes page PNGs, and prints a
single JSON document describing pages, text, text bounding boxes, embedded
objects and a coarse ink measurement. It never executes PDF content and never
touches the network.

usage: python3 -I pdf_inspect.py <pdf> <png-output-dir>
"""
import json
import os
import sys

import fitz  # PyMuPDF

pdf_path, out_dir = sys.argv[1], sys.argv[2]
os.makedirs(out_dir, exist_ok=True)
doc = fitz.open(pdf_path)
pages = []
for index, page in enumerate(doc):
    words = page.get_text("words")
    pix = page.get_pixmap(dpi=144, alpha=False)
    png_path = os.path.join(out_dir, f"page-{index + 1}.png")
    pix.save(png_path)
    sizes = [span["size"] for block in page.get_text("dict")["blocks"] for line in block.get("lines", []) for span in line["spans"]]
    samples = pix.samples
    step = pix.n
    dark = sum(1 for i in range(0, len(samples), step) if samples[i] < 128)
    total = pix.width * pix.height
    if words:
        bbox = [min(w[0] for w in words), min(w[1] for w in words), max(w[2] for w in words), max(w[3] for w in words)]
    else:
        bbox = None
    pages.append({
        "number": index + 1,
        "width": page.rect.width,
        "height": page.rect.height,
        "text": page.get_text("text", sort=True),
        "word_count": len(words),
        "text_bbox": bbox,
        "max_font_size": max(sizes) if sizes else 0,
        "images": len(page.get_images()),
        "links": len(page.get_links()),
        "png": png_path,
        "png_width": pix.width,
        "png_height": pix.height,
        "dark_pixel_ratio": dark / total if total else 0,
    })
print(json.dumps({
    "tool": "pymupdf",
    "version": fitz.__doc__.split()[1] if fitz.__doc__ else getattr(fitz, "VersionBind", "unknown"),
    "page_count": doc.page_count,
    "is_encrypted": doc.is_encrypted,
    "metadata": doc.metadata,
    "embedded_files": doc.embfile_count(),
    "pages": pages,
}))
