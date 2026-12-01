"""Regenerate synthetic fixtures with ReportLab (not required to run the tests)."""
from pathlib import Path
import reportlab
from reportlab.lib.pagesizes import A4
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

HERE = Path(__file__).resolve().parent
FONTS = Path(reportlab.__file__).resolve().parent / 'fonts'
pdfmetrics.registerFont(TTFont('FixtureVera', str(FONTS / 'VeraBd.ttf')))

for filename, font in [('standard.pdf', 'Helvetica-Bold'), ('embedded.pdf', 'FixtureVera')]:
    c = canvas.Canvas(str(HERE / filename), pagesize=A4, invariant=1)
    c.setCreator('GRIDGO synthetic font regression fixture')
    # Release QA reproduction: text in the top 30%, squares below it.
    for page, color in [(1, (0, 0, 0)), (2, (0, 0, 1)), (3, (1, 0, 0))]:
        c.setFont(font, 22)
        c.drawString(45, 780, 'GRIDGO RELEASE 5 - TEST ONLY')
        c.setFillColorRGB(*color)
        c.drawString(45, 720, f'Distinct preview page {page} of 3')
        c.rect(45 + page * 45, 450, 100, 100, fill=1)
        c.showPage()
    c.save()

c = canvas.Canvas(str(HERE / 'standard14.pdf'), pagesize=A4, invariant=1)
c.setCreator('GRIDGO synthetic font regression fixture')
for row, font in enumerate(pdfmetrics.standardFonts):
    c.setFont(font, 22)
    # Raw text keeps Symbol/Dingbats in their own encoding without ReportLab's
    # Unicode fallback replacing them with a different font.
    c._code.append(f'BT 1 0 0 1 45 {780 - row * 48} Tm (ABCDEFGHIJKLMNOPQRSTUVWXYZ) Tj ET')
c.save()
license_text = (FONTS / 'bitstream-vera-license.txt').read_text().split('Copyright FAQ')[0]
(HERE / 'FONT-LICENSE.txt').write_text(license_text.rstrip() + '\n')
