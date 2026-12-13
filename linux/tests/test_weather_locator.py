"""Airport reports, WeatherAPI.com and places read as the Windows app reads them (Observer, WeatherApi, Locator)."""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from livingearth import locator, weather  # noqa: E402

NOW = 1765260000000  # ms


class MetarTest(unittest.TestCase):
    def rows(self):
        t = NOW / 1000
        return json.dumps([
            {'icaoId': 'VGHS', 'name': 'Dhaka', 'lat': 23.84, 'lon': 90.4, 'obsTime': t - 1800, 'temp': 18, 'dewp': 17,
             'visib': '0.62', 'wxString': 'BR', 'rawOb': 'VGHS 090030Z 00000KT 1000 BR FEW015 BKN100CB TEMPO SCT010'},
            {'icaoId': 'VGHS', 'name': 'Dhaka', 'lat': 23.84, 'lon': 90.4, 'obsTime': t - 600, 'temp': 19, 'dewp': 17,
             'visib': '6+', 'rawOb': 'VGHS 090100Z 00000KT 9999 NSC'},
            {'icaoId': 'VGXX', 'name': 'Far', 'lat': 25.5, 'lon': 90.4, 'obsTime': t - 60, 'visib': '10+'},
            {'icaoId': 'VGOLD', 'name': 'Old', 'lat': 23.72, 'lon': 90.41, 'obsTime': t - 3 * 3600},
        ])

    def test_nearest_newest_recent(self):
        o = weather.pick_metar(self.rows(), 23.71, 90.41, NOW)
        self.assertEqual(o.id, 'VGHS')
        self.assertEqual(o.vis, 9999)
        self.assertEqual(o.sky, 'NSC')
        self.assertEqual(o.time, NOW - 600000)
        self.assertTrue(o.js().startswith("{ id: 'VGHS', name: 'Dhaka', km: 14.5, t: %d, temp: 19," % (NOW - 600000)))

    def test_sky_groups(self):
        self.assertEqual(weather.sky_of({'rawOb': 'X 1000 BR FEW015 BKN100CB BKN/// VV002 TEMPO SCT010'}),
                         'FEW015 BKN100CB VV002')
        self.assertEqual(weather.sky_of({'clouds': [{'cover': 'FEW', 'base': 1500}, {'cover': 'OVX', 'base': 200}]}),
                         'FEW015 VV002')
        self.assertEqual(weather.visibility({'visib': '0.62'}), 1000)

    def test_trend(self):
        # 2026-12-13: fog at 13:30 with rain on the way, and it poured ten minutes later
        self.assertEqual(weather.trend_of({'rawOb': 'METAR VGHS 130730Z 06006KT 0800 R14/1700N FG OVC004 20/19 Q1011 TEMPO RA'}),
                         'TEMPO RA')
        self.assertEqual(weather.trend_of({'rawOb': 'X 0700 FG BKN004 Q1012 BECMG 0800 FG RMK AO2='}), 'BECMG 0800 FG')
        self.assertEqual(weather.trend_of({'rawOb': 'X 9999 NSC 19/17 Q1012'}), '')
        self.assertEqual(weather.trend_of({}), '')

    def test_box(self):
        self.assertEqual(weather.box(23.71, 90.41), '23,89.5,24.5,91.5')


class WeatherApiTest(unittest.TestCase):
    def test_parse(self):
        r = weather.parse_weatherapi(json.dumps({'current': {
            'last_updated_epoch': 1765260000, 'condition': {'text': 'Mist', 'code': 1030}, 'cloud': 25, 'vis_km': 2.5,
            'temp_c': 17.5, 'dewpoint_c': 16, 'humidity': 94, 'wind_kph': 3.6, 'wind_degree': 10, 'gust_kph': '7',
            'precip_mm': 0, 'air_quality': {'pm2_5': 120.4, 'pm10': 150, 'us-epa-index': 4}}}))
        self.assertEqual(r.js(), "{ t: 1765260000000, code: 1030, text: 'Mist', cloud: 25, vis: 2500, temp: 17.5, "
                                 "dewp: 16, hum: 94, wind: 3.6, dir: 10, gust: null, precip: 0, pm25: 120.4, pm10: 150, "
                                 "aqi: 4 }")
        self.assertIsNone(weather.parse_weatherapi('{"error":{"message":"API key is invalid."}}'))
        self.assertEqual(weather.refusal('{"error":{"code":2006,"message":"API key is invalid."}}'), 'API key is invalid.')

    def test_key_and_place(self):
        self.assertTrue(weather.key_looks_right('a' * 31))
        self.assertFalse(weather.key_looks_right('abc def'))
        self.assertEqual(weather.where(23.7104, 90.4074), '23.71,90.41')


class LocatorTest(unittest.TestCase):
    def test_search_by_name_and_by_numbers(self):
        def get(url):
            if 'geocoding' in url:
                self.assertIn('name=Kathmandu%20Valley', url)
                return {'results': [{'latitude': 27.7017, 'longitude': 85.3206, 'name': 'Kathmandu', 'admin1': 'Bagmati',
                                     'country': 'Nepal'}, {'name': 'broken'}]}
            return {'address': {'town': 'Namche'}, 'name': 'x'}
        rows = locator.search('Kathmandu Valley', get)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].detail, 'Kathmandu, Bagmati, Nepal')
        p = locator.search('27.8, 86.71', get)[0]
        self.assertEqual(p.name, 'Namche')
        self.assertEqual(p.detail, 'Namche (27.80° N, 86.71° E)')
        self.assertEqual(locator.search('95, 10', get), [])

    def test_detect_prefers_the_location_service(self):
        prev = locator.Place(27.7, 85.32, 'Kathmandu', 'Kathmandu, Nepal', 'x')
        p = locator.detect(prev, False, from_desktop=lambda ask: (27.701, 85.321), get=lambda u: 1 / 0)
        self.assertEqual((p.name, p.source), ('Kathmandu', locator.FROM_DESKTOP_TEXT))
        p = locator.detect(None, False, from_desktop=lambda ask: None,
                           get=lambda u: {'success': True, 'city': 'Pokhara', 'country': 'Nepal', 'latitude': 28.2,
                                          'longitude': 83.98})
        self.assertEqual((p.detail, p.source), ('Pokhara, Nepal', locator.FROM_INTERNET_TEXT))


if __name__ == '__main__':
    unittest.main()
