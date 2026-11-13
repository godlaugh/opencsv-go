import importlib.util
import io
import sys
import unittest
import zipfile
from pathlib import Path

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('native_oracle', Path(__file__).with_name('verify-native-storage.py'))
oracle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(oracle)


class NativeOracleControls(unittest.TestCase):
    def test_changed_value(self):
        with self.assertRaisesRegex(ValueError, 'mismatch'):
            oracle.verify_rows([['id', 'category', 'changed']])

    def test_missing_eof_rows(self):
        with self.assertRaisesRegex(ValueError, 'incomplete'):
            oracle.verify_rows([oracle.expected_row(0)])

    def test_duplicate_coordinate_values(self):
        with self.assertRaisesRegex(ValueError, 'mismatch'):
            oracle.verify_rows([oracle.expected_row(0), oracle.expected_row(1), oracle.expected_row(1)])

    def test_unaccounted_shared_strings(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, 'w') as archive:
            archive.writestr('xl/sharedStrings.xml', '<sst/>')
        with zipfile.ZipFile(data) as archive:
            with self.assertRaisesRegex(ValueError, 'unexpected shared strings'):
                list(oracle.xml_rows(archive))

    def test_wrong_xml_coordinate(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, 'w') as archive:
            archive.writestr('xl/workbook.xml', f'<workbook xmlns="{oracle.NS[1:-1]}"><sheets><sheet name="Data"/></sheets></workbook>')
            archive.writestr('xl/worksheets/sheet1.xml', f'<worksheet xmlns="{oracle.NS[1:-1]}"><sheetData><row r="1"><c r="A2"><v>1</v></c></row></sheetData></worksheet>')
        with zipfile.ZipFile(data) as archive:
            with self.assertRaisesRegex(ValueError, 'wrong worksheet coordinates'):
                list(oracle.xml_rows(archive))


if __name__ == '__main__':
    unittest.main()
