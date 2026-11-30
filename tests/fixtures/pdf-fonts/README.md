# Synthetic PDF font fixtures

`standard.pdf` reproduces the release QA three-page A4 document: non-embedded
Type 1 Helvetica/Helvetica-Bold, two text lines in the top 30% of each page,
and black/blue/red squares below. The Helvetica resource is ReportLab's default;
the visible text uses Helvetica-Bold. No customer content is included.

`embedded.pdf` has the same layout with subset-embedded Bitstream Vera Bold.
Its font license is in `FONT-LICENSE.txt`. Installed substitutes must not change
its raster pixels. `standard14.pdf` exercises all 14 standard PDF font faces,
one text row per face (Helvetica, Courier, Times, Symbol and ZapfDingbats).

Regenerate with `python3 tests/fixtures/pdf-fonts/generate.py` after installing
ReportLab in a scratch environment. Tests read the committed PDFs and need only
the shipped Poppler/ImageMagick tools, with no Python or ReportLab dependency.
