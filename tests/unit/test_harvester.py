"""Run from the source tree with PYTHONPATH=python3 python3 tests/unit/test_harvester.py."""

import json
import os
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from cinnamon import harvester


class ThumbnailTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        directory = stack.enter_context(tempfile.TemporaryDirectory())
        cache_dir = patch.object(harvester.GLib, 'get_user_cache_dir', return_value=directory)
        stack.enter_context(cache_dir)
        stack.enter_context(patch.dict(os.environ, {'no_proxy': '127.0.0.1'}))
        stack.enter_context(patch.object(harvester.Harvester, '_load_metadata'))
        with patch.object(harvester.Gio.Settings, 'new'):
            self.harvester = harvester.Harvester('applet')
        self.cache = Path(self.harvester.cache_folder)
        self.clients = set()
        self.release = threading.Event()
        test = self

        class Handler(SimpleHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def send_head(self):
                if self.path.startswith('/first.png'):
                    test.release.wait(3)
                if self.path.split('?')[0].endswith('.png'):
                    test.clients.add(self.client_address)
                return super().send_head()

            def log_message(self, *args):
                pass

        self.site = Path(directory) / 'site'
        self.site.mkdir()
        index = {}
        for name in ('first', 'second', 'third'):
            Image.new('RGB', (1, 1)).save(self.site / f'{name}.png')
            index[name] = {'icon': f'/{name}.png', 'file': f'/{name}.zip'}
        (self.site / 'index.json').write_text(json.dumps(index), encoding='utf-8')

        handler = partial(Handler, directory=str(self.site))
        server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(self.release.set)
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        url = f'http://127.0.0.1:{server.server_port}'
        stack.enter_context(patch.object(harvester, 'URL_SPICES_HOME', url))
        stack.enter_context(patch.dict(harvester.SPICE_MAP['applet'], url=url + '/index.json'))

    def test_reuses_connections(self):
        self.release.set()
        executor = ThreadPoolExecutor(max_workers=1)
        with patch.object(harvester, 'ThreadPoolExecutor', return_value=executor):
            self.harvester.refresh(full=True, force=True)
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

        self.harvester.refresh(full=True, force=True, progress_callback=on_progress)
        self.assertEqual(progress, [(n, 1, 3, threading.get_ident()) for n in range(1, 4)])
        for path in self.site.glob('*.png'):
            self.assertEqual((self.cache / path.name).read_bytes(), path.read_bytes())


if __name__ == '__main__':
    unittest.main()
