"""Fixture-only transport for the browser checks. No HTTP server is started."""

import argparse
import hashlib
import json
import os
import re
from pathlib import Path
from urllib.parse import urlsplit

STATIC = Path(__file__).resolve().parents[1] / 'app' / 'static'
MANIFEST = Path(__file__).with_name('browser_assets.json')
LOCAL = {
    '/': 'index.html', '/history': 'history.html',
    **{'/static/' + name: name for name in (
        'calibration.html', 'archive-advanced.js', 'pt-stats.js',
        'pt-tokens.css', 'pt-shell.css', 'pt-monitor.css', 'pt-archive.css', 'pt-calibration.css', 'pt-shell.js', 'pt-icons.svg',
        'fonts/inter.woff2', 'fonts/cascadia-mono.woff2',
    )},
}
MIME = {'.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript',
        '.svg': 'image/svg+xml', '.woff2': 'font/woff2'}


def static_response(path, root=STATIC):
    name = LOCAL.get(path)
    if not name:
        return None
    file = root.resolve() / name
    if file.resolve() != file or not file.is_file():
        return None
    return {'content_type': MIME[file.suffix], 'body': file.read_bytes()}


def checked_asset(directory, digest):
    if not re.fullmatch(r'[0-9a-f]{64}', digest):
        raise ValueError('Invalid asset digest')
    path = directory / digest
    if path.is_symlink():
        raise ValueError('Unexpected symlink in asset cache')
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f'Wrong content digest: {path}')
    return data


def cache_path():
    return Path(os.environ.get('PTKIT_QA_ASSETS', '~/.cache/ptkit-qa-assets')).expanduser()


def load_assets():
    # This function never downloads or repairs a missing dependency.
    return {entry['url']: {
        'body': checked_asset(cache_path(), entry['sha256']),
        'content_type': entry['mime'], 'headers': {'Access-Control-Allow-Origin': '*'},
    } for entry in json.loads(MANIFEST.read_text())}


def fetch_dependencies():
    """Explicit provisioning only. Changes to third-party bytes need manual review."""
    import requests

    destination = cache_path()
    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    for entry in json.loads(MANIFEST.read_text()):
        url, digest = entry['url'], entry['sha256']
        source = urlsplit(url)
        permitted = {'cdn.jsdelivr.net': '/npm/', 'fonts.googleapis.com': '/css2',
                     'fonts.gstatic.com': '/s/roboto/'}
        if (source.scheme != 'https' or source.netloc not in permitted
                or not source.path.startswith(permitted[source.netloc])):
            raise ValueError(f'Not a pinned dependency source: {url}')
        try:
            checked_asset(destination, digest)
            continue
        except FileNotFoundError:
            pass
        response = requests.get(url, allow_redirects=False, timeout=20, headers={
            'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
                          '(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'})
        if response.status_code != 200 or hashlib.sha256(response.content).hexdigest() != digest:
            raise ValueError(f'Cannot verify pinned dependency: {url}')
        with (destination / digest).open('xb') as file:
            file.write(response.content)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fetch', action='store_true', help='Fetch missing pinned dependencies only')
    if parser.parse_args().fetch:
        fetch_dependencies()
    print(f'{len(load_assets())} dependencies verified in {cache_path()}')
