"""Multi-frame transport contracts for trusted application calls."""

import base64
import json
import struct
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from auroraview_offscreen import FrameDecoder, ProtocolError  # noqa: E402
from auroraview_offscreen.protocol import MAX_CALL  # noqa: E402


def message(payload, **fields):
    data = {
        "type": "call",
        "surface_id": "main",
        "generation": 2,
        "id": "call-1",
        "method": "assistant.submit",
        "params_encoding": "json-utf8",
        **fields,
    }
    header = json.dumps(data).encode()
    return struct.pack("<II", len(header), len(payload)) + header + payload


class PackagedCallTests(unittest.TestCase):
    def test_fragmented_one_mib_image_round_trips(self):
        image = base64.b64encode(b"x" * (1024 * 1024)).decode()
        payload = json.dumps({"data": image, "label": "reference"}).encode()
        raw = message(payload)
        decoder = FrameDecoder()
        self.assertEqual(decoder.feed(raw[:32]), [])
        self.assertEqual(decoder.feed(raw[32:80000]), [])
        result = decoder.feed(raw[80000:])
        self.assertEqual(result[0]["params"]["data"], image)
        self.assertNotIn("params_encoding", result[0])
        self.assertEqual(result[0]["generation"], 2)
        self.assertEqual(decoder.pending, 0)

    def test_rejects_ambiguous_or_invalid_parameters(self):
        for raw in (
            message(b"{}", params={}),
            message(b"{}", params_encoding="other"),
            message(b"{}", generation=True),
            message(b"{}", id=""),
            message(b"{}", surface_id=None),
            message(b""),
            message(b"\xff"),
            message(b"NaN"),
            message(b"{" + b" " * MAX_CALL + b"}"),
        ):
            with self.assertRaises(ProtocolError):
                FrameDecoder().feed(raw)
