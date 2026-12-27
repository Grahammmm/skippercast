import unittest

from research.scripts.inspect_noaa_bag_grids import scan


class RegularNativeDepthTests(unittest.TestCase):
    def test_large_survey_selection_fails_if_requested_source_is_missing(self):
        inventory = {'scope': 'noaa-bag-head-inventory', 'files': []}
        products = {'scope': 'noaa-survey-product-links', 'surveys': []}
        with self.assertRaisesRegex(ValueError, 'Requested survey'):
            scan(inventory, products, None, max_bytes=200_000_000,
                 survey_ids=['W00456'])


if __name__ == '__main__':
    unittest.main()
