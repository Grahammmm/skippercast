"""Original USGS composite-code protection."""
import unittest

import numpy as np

from research.scripts.import_usgs_seafloor_character import class_mask


class UsgsCsmpSourceTests(unittest.TestCase):
    def test_composite_class_three_uses_reviewed_ones_digit(self):
        codes = np.array([[-128, 1, 3, 13, 53, 63, 103, 113, 14]], dtype='int16')
        source = {'class': 3, 'class_code_rule': 'ones-digit',
                  'valid_codes': [-128, 1, 3, 13, 53, 63, 103, 113, 14]}
        self.assertEqual(class_mask(codes, source).tolist()[0],
                         [False, False, True, True, True, True, True, True, False])
        with self.assertRaisesRegex(ValueError, 'Unreviewed seafloor class code'):
            class_mask(np.array([[23]]), source)


if __name__ == '__main__':
    unittest.main()
