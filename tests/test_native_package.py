"""Opt-in protocol integration against a preverified private renderer bundle."""

import hashlib
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from auroraview_offscreen import RendererProcess, resolve_bundle  # noqa: E402

BUNDLE = os.environ.get("AURORAVIEW_PACKAGE_TEST_BUNDLE")
STARTUP = """
import { value } from './client.js';
(async () => {
  if (location.href !== 'auroraview://app/__host__.html') return;
  const api = window.auroraview;
  if (await api.call('test.open', {value}) !== 'ready') return;
  const ok = await api.call('test.attachment', {data: 'Q'.repeat(1398104)});
  await api.call('test.receipt', {ok});
})();
"""


@unittest.skipUnless(BUNDLE, "Set AURORAVIEW_PACKAGE_TEST_BUNDLE to a verified portable bundle")
class NativePackageTests(unittest.TestCase):
    def test_private_document_can_complete_a_large_call_and_publish_a_frame(self):
        executable, helper = resolve_bundle(BUNDLE)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source = b"export const value = 'verified';"
            (root / "client.js").write_bytes(source)
            package = {
                "root": str(root),
                "assets": {"client.js": hashlib.sha256(source).hexdigest()},
                "document": (
                    '<!doctype html><meta charset="utf-8"><main>Package test</main>'
                    '<script type="module" src="./__host__.mjs"></script>'
                ),
                "startup": STARTUP,
            }
            renderer = RendererProcess(executable, helper, startup_timeout=180)
            try:
                self.exercise(renderer, package)
                renderer.close_surface("document", 1)
            finally:
                # Preserve ownership and keep pumping while OS cleanup is pending.
                renderer.shutdown()
                until = time.monotonic() + 30
                while not renderer.closed and time.monotonic() < until:
                    renderer.poll()
                    time.sleep(0.02)
                if not renderer.closed:
                    renderer.terminate(timeout=3)
                self.assertTrue(renderer.closed)

    def exercise(self, renderer, package):
        hidden = frame = False
        calls = [
            ("test.open", {"value": "verified"}, "ready"),
            ("test.attachment", {"data": "Q" * 1398104}, True),
            ("test.receipt", {"ok": True}, None),
        ]
        deadline = time.monotonic() + 300
        while not renderer.closed and time.monotonic() < deadline:
            for message in renderer.poll():
                kind = message["type"]
                if kind == "error":
                    self.fail(message.get("message", "renderer error"))
                if kind == "ready" and not message.get("surface_id"):
                    renderer.create("document", 1, 224, 188, package=package)
                    continue
                if kind not in ("ready", "frame", "call"):
                    continue
                self.assertEqual((message["surface_id"], message["generation"]), ("document", 1))
                if kind == "ready":
                    self.assertIs(message["visible"], False)
                    self.assertIs(message["focused"], False)
                    hidden = True
                elif kind == "frame":
                    self.assertEqual(len(message["payload"]), 224 * 188 * 4)
                    frame = True
                else:
                    self.assertTrue(calls, "unexpected call")
                    method, params, result = calls.pop(0)
                    self.assertEqual(message["method"], method)
                    self.assertTrue(message["params"] == params, "package parameters changed")
                    renderer.call_result("document", 1, message["id"], True, result=result)
            if hidden and frame and not calls:
                return
            time.sleep(0.01)
        self.fail("The hidden package did not produce all expected receipts and a frame")
