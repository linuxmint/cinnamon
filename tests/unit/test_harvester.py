"""Run from the source tree with PYTHONPATH=python3 python3 tests/unit/test_harvester.py."""

import os
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from cinnamon import harvester


class ThumbnailTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        directory = stack.enter_context(tempfile.TemporaryDirectory())
        stack.enter_context(patch.object(harvester.GLib, 'get_user_cache_dir', return_value=directory))
        stack.enter_context(patch.dict(os.environ, {'no_proxy': '127.0.0.1'}))
        with patch.object(harvester.Gio.Settings, 'new'), patch.object(harvester.Harvester, '_load_metadata'):
            self.harvester = harvester.Harvester('applet')
        self.cache = Path(self.harvester.cache_folder)
        self.cache.mkdir(parents=True)
        self.clients = set()
        self.release = threading.Event()
        test = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def do_GET(self):
                test.clients.add(self.client_address)
                if self.path.startswith('/first.png'):
                    test.release.wait(3)
                self.send_response(200)
                self.send_header('Content-Length', '4')
                self.end_headers()
                self.wfile.write(b'data')

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(self.release.set)
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        url = f'http://127.0.0.1:{server.server_port}'
        stack.enter_context(patch.object(harvester, 'URL_SPICES_HOME', url))
        self.harvester.index_cache = {name: {'icon': f'/{name}.png', 'file': f'/{name}.zip'}
                                      for name in ('first', 'second', 'third')}

    def test_reuses_connections(self):
        self.release.set()
        with patch.object(harvester, 'ThreadPoolExecutor', return_value=ThreadPoolExecutor(max_workers=1)):
            self.harvester._update_local_thumbs()
        self.assertEqual(len(self.clients), 1)
        self.assertEqual(len(list(self.cache.glob('*.png'))), 3)

    def test_slow_first_thumbnail_does_not_hold_up_progress(self):
        progress = []

        def on_progress(count, block_size, total):
            progress.append((count, block_size, total, threading.get_ident()))
            if count == 1:
                self.assertFalse((self.cache / 'first.png').exists())
                self.assertTrue(any(self.cache.glob('*.png')))
                self.release.set()

        self.harvester._update_local_thumbs(on_progress)
        self.assertEqual(progress, [(n, 1, 3, threading.get_ident()) for n in range(1, 4)])
        for name in self.harvester.index_cache:
            self.assertEqual((self.cache / f'{name}.png').read_bytes(), b'data')


if __name__ == '__main__':
    unittest.main()
