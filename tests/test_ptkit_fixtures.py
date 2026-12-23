"""The QA transport has no online fallback or arbitrary filesystem route."""

import hashlib

import pytest

from tests.ptkit_fixtures import checked_asset, static_response


@pytest.mark.parametrize('url', [
    '/api/check_command', '/api/insert_data', '/static/index.html.bak',
    '/static/../main.py', '/static/not-listed.js', '/static/pt-stats.js?other=1',
    '//not-a-test-origin/pt-stats.js', '/history#alias', '/static/pt-shell.css',
])
def test_unknown_or_unavailable_path_is_not_served(url, tmp_path):
    assert static_response(url, tmp_path) is None


@pytest.mark.parametrize(('path', 'filename', 'mime'), [
    ('/', 'index.html', 'text/html'), ('/history', 'history.html', 'text/html'),
    ('/static/calibration.html', 'calibration.html', 'text/html'),
    ('/static/pt-shell.css', 'pt-shell.css', 'text/css'),
    ('/static/pt-monitor.css', 'pt-monitor.css', 'text/css'),
    ('/static/pt-archive.css', 'pt-archive.css', 'text/css'),
    ('/static/pt-calibration.css', 'pt-calibration.css', 'text/css'),
    ('/static/pt-shell.js', 'pt-shell.js', 'application/javascript'),
    ('/static/pt-stats.js', 'pt-stats.js', 'application/javascript'),
    ('/static/pt-icons.svg', 'pt-icons.svg', 'image/svg+xml'),
    ('/static/fonts/inter.woff2', 'fonts/inter.woff2', 'font/woff2'),
])
def test_explicit_local_asset_types(path, filename, mime, tmp_path):
    file = tmp_path / filename
    file.parent.mkdir(exist_ok=True)
    file.write_bytes(b'test data')
    assert static_response(path, tmp_path) == {'content_type': mime, 'body': b'test data'}


def test_symlink_is_not_a_local_asset(tmp_path):
    (tmp_path / 'other').write_bytes(b'not a page')
    (tmp_path / 'index.html').symlink_to(tmp_path / 'other')
    assert static_response('/', tmp_path) is None


def test_cached_dependency_must_match_digest(tmp_path):
    digest = hashlib.sha256(b'expected').hexdigest()
    with pytest.raises(FileNotFoundError):
        checked_asset(tmp_path, digest)
    (tmp_path / digest).write_bytes(b'different')
    with pytest.raises(ValueError, match='digest'):
        checked_asset(tmp_path, digest)
    with pytest.raises(ValueError):
        checked_asset(tmp_path, '../other')


def test_cached_dependency_accepts_only_an_intact_regular_file(tmp_path):
    payload = b'verified'
    digest = hashlib.sha256(payload).hexdigest()
    real = tmp_path / 'original'
    real.write_bytes(payload)
    (tmp_path / digest).symlink_to(real)
    with pytest.raises(ValueError, match='symlink'):
        checked_asset(tmp_path, digest)
    valid = tmp_path / 'clean'
    valid.mkdir()
    (valid / digest).write_bytes(payload)
    assert checked_asset(valid, digest) == payload
