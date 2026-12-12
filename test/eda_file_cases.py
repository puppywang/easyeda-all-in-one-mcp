"""Small generated boards exercising the EasyEDA Pro 4.1 export formats."""
import base64
import copy
import io
import json
import sys
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "src"))
sys.path.insert(0, str(root / "pcb-flow"))
import fab_assembly as fab
import silk_placer as silk

BOM = "Quantity\tDesignator\n2\tR1,J1\n".encode("utf-16")
CPL = ('Designator\tMid X\tMid Y\tLayer\tRotation\r\n'
       '"R1"\t"0mm"\t"0mm"\t"T"\t"0"\r\n'
       '"R2"\t"2.54mm"\t"0mm"\t"B"\t"90"\r\n'
       '"J1"\t"5.08mm"\t"0mm"\t"T"\t"0"\r\n').encode("utf-16")
PROBE = {"lengthUnit": "mil",
         "components": {"fields": ["COMPONENT_NAME", "LAYER", "X_COORDINATE", "Y_COORDINATE", "ANGLE"],
                        "rows": [["R1", "T", 0, 0, 0], ["R2", "B", 100, 0, 90], ["J1", "T", 200, 0, 0]]},
         "pins": {"fields": ["PIN_NAME", "PIN_X", "PIN_Y", "LAYER", "PIN_TYPE", "PAD_SIZEX", "PAD_SIZEY"],
                  "rows": [["R1_1", 0, 0, "T", "SMD", 40, 40], ["R2_1", 100, 0, "B", "SMD", 40, 40],
                           ["R2_1", 100, 50, "B", "SMD", 40, 40], ["J1_1", 200, 0, "T", "DIP", 40, 40],
                           ["J1_1", 200, 0, "T", "DIP", 40, 40]]}}
HEADER = b"%FSLAX45Y45*%\r\n%MOMM*%\r\n%ADD10R,0.8X0.8*%\r\nG54D10*\r\n"
TOP = HEADER + b"G01X0Y0D03*\r\nM02*\r\n"
BOTTOM = HEADER + (b"G36*\nG01X214000Y-40000D02*\nG01X294000Y-40000D01*\nG01X294000Y40000D01*\n"
                   b"G01X214000Y40000D01*\nG01X214000Y-40000D01*\nG37*\r\nG01X254000Y127000D03*\r\nM02*\r\n")


def gerber(probe=PROBE, top=TOP, bottom=BOTTOM):
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as z:
        z.writestr("FlyingProbeTesting.json", json.dumps(probe))
        z.writestr("paste.GTP", top)
        z.writestr("paste.GBP", bottom)
    return data.getvalue()


class Manufacturing(unittest.TestCase):
    def test_default_read_only(self):
        report = {}
        self.assertEqual(fab.audit(BOM, CPL, gerber(), None, report), {})
        self.assertEqual(report["status"], "review")
        self.assertEqual(report["paste"]["B"]["outsideBom"], {"R2": 2})
        self.assertEqual(report["throughHoleOnly"], ["J1"])

    def test_two_sides_and_manual(self):
        report = {}
        out = fab.audit(BOM, CPL, gerber(), {"dnp": ["R2"]}, report)
        self.assertEqual(out["TopPaste.GTP"], TOP)
        self.assertEqual(out["BottomPaste.GBP"], HEADER + b"\r\n\r\nM02*\r\n")
        self.assertEqual(out["BOM.csv"], BOM)
        self.assertEqual(out["CPL.csv"], "".join(s for s in CPL.decode("utf-16").splitlines(True) if "R2" not in s).encode("utf-16"))
        out = fab.audit(BOM, CPL, gerber(), {"dnp": ["R2"], "manual": ["R1"]}, report)
        self.assertEqual(out["BOM.csv"], BOM)
        self.assertEqual(out["TopPaste.GTP"], HEADER + b"\r\nM02*\r\n")
        self.assertEqual(report["cplRemoved"], ["R1", "R2"])

    def test_mismatched_manifest(self):
        for spec in ({"dnp": []}, {"dnp": ["R1"]}, {"dnp": ["R2"], "manual": ["Z"]}):
            with self.subTest(spec=spec), self.assertRaises(ValueError):
                fab.audit(BOM, CPL, gerber(), spec, {})
        with self.assertRaisesRegex(ValueError, "Quantity"):
            fab.audit(BOM.decode("utf-16").replace("2", "3").encode(), CPL, gerber(), None, {})
        with self.assertRaisesRegex(ValueError, "Stale"):
            fab.audit(BOM, CPL.decode("utf-16").replace("2.54", "2.64").encode(), gerber(), None, {})

    def test_ambiguous_or_unrecognized_paste(self):
        probe = copy.deepcopy(PROBE)
        probe["pins"]["rows"].append(["R1_2", 101, 0, "B", "SMD", 40, 40])
        for raw in (gerber(probe), gerber(bottom=BOTTOM.replace(b"127000", b"150000")),
                    gerber(top=b"G04 Layer: BottomPasteMaskLayer*\n" + TOP),
                    gerber(bottom=BOTTOM.replace(b"254000Y127000D03*", b"254000Y127000D03*\nG01X254000Y127000D03*")),
                    gerber(top=TOP.replace(b"MOMM", b"MOIN")), gerber(bottom=BOTTOM.replace(b"G36*", b"%LPC*%\nG36*")),
                    gerber(bottom=BOTTOM.replace(b"G37*", b"")), gerber(bottom=HEADER + b"M02*\n")):
            with self.subTest(length=len(raw)), self.assertRaises(ValueError):
                fab.audit(BOM, CPL, raw, {"dnp": ["R2"]}, {})


DSN = """(pcb demo
 (parser (string_quote "))
 (unit mil)
 (placement (place_control (flip_style mirror_first))
  (component "F (1)" (place R1 0 0 front 90) (place R2 100 0 back 90)))
 (library
   (image "F (1)" (pin ps0 1 10 5) (pin ps6 (rotate 90) 2 20 5))
   (padstack ps0 (shape (circle TopLayer 4)))
   (padstack ps6 (shape (polygon TopLayer 0
      -2 -1 2 -1
       2 1 -2 1))))
)"""


class Silk(unittest.TestCase):
    def test_relative_placements(self):
        board = [dict(des="R1", pins=[dict(x=5, y=10), dict(x=5, y=20)]),
                 dict(des="R2", pins=[dict(x=105, y=-10), dict(x=105, y=-20)])]
        with patch.object(Path, "read_text", return_value=DSN):
            pads = silk.pad_boxes("input", 10, 0, board)
            self.assertEqual(len(pads), 4)
            self.assertEqual([tuple(round(v, 2) for v in b) for b, _ in pads],
                             [(3, 8, 7, 12), (3, 19, 7, 21), (103, -12, 107, -8), (103, -21, 107, -19)])
            self.assertEqual([s for _, s in pads], [{"TopLayer"}]*2 + [{"BottomLayer"}]*2)
            board[1]["pins"][0]["x"] += 1
            with self.assertRaisesRegex(ValueError, "mismatch"):
                silk.pad_boxes("input", 10, 0, board)

    def test_unknown_padstack_and_truncation(self):
        for text in (DSN.replace("(pin ps6", "(pin broken"), DSN[:-1], DSN.replace("polygon", "unknown")):
            with patch.object(Path, "read_text", return_value=text), self.assertRaises(ValueError):
                silk.pad_boxes("input", 0, 0)


if __name__ == "__main__":
    if "--fixture" in sys.argv:
        print(json.dumps({k: base64.b64encode(v).decode() for k, v in
                          dict(bom=BOM, cpl=CPL, gerber=gerber()).items()}))
    else:
        unittest.main()
