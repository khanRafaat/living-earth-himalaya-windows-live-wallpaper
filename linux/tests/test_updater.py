"""The Linux updater takes only what the Windows one would: from this project, newer, checked by size and SHA-256."""
import hashlib
import io
import os
import shutil
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from livingearth import updater  # noqa: E402

P = updater.parse


def release(tag, pre=False, name=None, url=None, digest='sha256:' + 'a' * 64, size=1000, draft=False):
    v = P(tag)
    name = name or updater.asset_name(v)
    return {'tag_name': tag, 'prerelease': pre, 'draft': draft, 'html_url': updater.PROJECT_URL + '/releases/tag/' + tag,
            'assets': [{'name': 'LivingEarthHimalaya-%s.exe' % tag[1:], 'browser_download_url': 'x'},
                       {'name': name, 'browser_download_url': url or updater.DOWNLOAD_PREFIX + tag + '/' + name,
                        'digest': digest, 'size': size}]}


def make_tar(ver, extra=None):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as t:
        data = ("VERSION = '%s'\n" % ver).encode()
        info = tarfile.TarInfo('living-earth-himalaya/livingearth/version.py')
        info.size = len(data)
        t.addfile(info, io.BytesIO(data))
        if extra:
            info = tarfile.TarInfo(extra)
            info.size = 1
            t.addfile(info, io.BytesIO(b'x'))
    return buf.getvalue()


class ParseTest(unittest.TestCase):
    def test_versions(self):
        self.assertEqual(P('v3.1.0'), (3, 1, 0, 9, 0))
        self.assertEqual(P('3.1'), (3, 1, 0, 9, 0))
        self.assertLess(P('v3.1.0-beta.1'), P('v3.1.0-beta.2'))
        self.assertLess(P('v3.1.0-beta.2'), P('v3.1.0'))
        self.assertGreater(P('v3.1.0-beta.1'), P('v3.0.1'))
        self.assertIsNone(P('latest'))
        self.assertEqual(updater.text(P('v3.1.0-rc.2')), '3.1.0-rc.2')


class PickTest(unittest.TestCase):
    def test_a_release_follows_only_releases(self):
        cur = P('3.1.0')
        self.assertIsNone(updater.pick([release('v3.2.0-beta.1', pre=True)], cur))
        r = updater.pick([release('v3.2.0')], cur)
        self.assertEqual(r.text, '3.2.0')
        self.assertEqual(r.sha256, 'a' * 64)

    def test_a_beta_follows_betas_to_the_release(self):
        cur = P('3.1.0-beta.1')
        rels = [release('v3.1.0-beta.2', pre=True), release('v3.0.1'), release('v3.1.0')]
        self.assertEqual(updater.pick(rels, cur).text, '3.1.0')
        self.assertEqual(updater.pick(rels[:2], cur).text, '3.1.0-beta.2')

    def test_refuses_what_it_cant_check(self):
        cur = P('3.0.1')
        self.assertIsNone(updater.pick([release('v3.0.1')], cur))  # not newer
        self.assertIsNone(updater.pick([release('v3.2.0', draft=True)], cur))
        self.assertIsNone(updater.pick([release('v3.2.0', url='https://evil.example/x.tar.gz')], cur))
        self.assertIsNone(updater.pick([release('v3.2.0', digest='')], cur))
        self.assertIsNone(updater.pick([release('v3.2.0', size=0)], cur))
        self.assertIsNone(updater.pick([release('v3.2.0', name='other.tar.gz')], cur))


class DownloadTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def fetch(self, data, ver='3.2.0', size=None, sha=None):
        r = updater.Release(P(ver), updater.DOWNLOAD_PREFIX + 'x', '', sha or hashlib.sha256(data).hexdigest(),
                            len(data) if size is None else size)
        return updater.download(r, os.path.join(self.dir, 'dl'), opener=lambda req, timeout: io.BytesIO(data)), r

    def test_downloads_checks_and_unpacks(self):
        path, r = self.fetch(make_tar('3.2.0'))
        target = updater.unpack(path, os.path.join(self.dir, 'apps'), r.version)
        self.assertTrue(os.path.isfile(os.path.join(target, 'livingearth', 'version.py')))
        self.assertTrue(target.endswith('app-3.2.0'))

    def test_refuses_a_wrong_file(self):
        data = make_tar('3.2.0')
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            self.fetch(data, sha='b' * 64)
        with self.assertRaisesRegex(ValueError, 'larger'):
            self.fetch(data, size=10)
        with self.assertRaisesRegex(ValueError, 'version 3.1.9'):
            self.fetch(make_tar('3.1.9'))
        with self.assertRaisesRegex(ValueError, 'outside'):
            self.fetch(make_tar('3.2.0', extra='living-earth-himalaya/../../evil'))
        self.assertEqual([n for n in os.listdir(os.path.join(self.dir, 'dl'))], [])

    def test_marks_and_clean_up(self):
        apps = os.path.join(self.dir, 'apps')
        for n in ('app-3.0.1', 'app-3.1.0', 'app-3.2.0', 'app-3.2.0.new'):
            os.makedirs(os.path.join(apps, n))
        updater.mark(apps, 'handover', '3.2.0')
        updater.mark(apps, 'failed', '3.1.0')
        self.assertEqual(updater.remembered(apps), {'handover': '3.2.0', 'failed': '3.1.0'})
        updater.mark(apps, 'handover', '')
        self.assertEqual(updater.remembered(apps), {'failed': '3.1.0'})
        updater.clean_up(apps, P('3.2.0'))
        self.assertEqual(sorted(n for n in os.listdir(apps) if n.startswith('app-')), ['app-3.2.0'])


if __name__ == '__main__':
    unittest.main()
