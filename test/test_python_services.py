import tempfile
import unittest
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as parquet

from server_python.copilot import parse_rule_description
from server_python.input_parser import read_input_file


class CopilotRuleParsingTest(unittest.TestCase):
    def test_extracts_the_matching_imported_value(self):
        parsed = parse_rule_description(
            "Get EmployerPreference_Value where EmployerPreference_Name is FitForDutyTo",
            ["EmployerPreference_Name", "EmployerPreference_Value"],
        )
        self.assertEqual(parsed, {
            "condition": {
                "field": "EmployerPreference_Name",
                "operator": "eq",
                "value": "FitForDutyTo",
            },
            "action": {"type": "extract", "field": "EmployerPreference_Value"},
        })

    def test_handles_comparison_aggregation_and_ambiguous_leaf_fields(self):
        comparison = parse_rule_description("age greaterthan 18 then approve", ["age"])
        self.assertEqual(comparison["condition"], {"field": "age", "operator": "gt", "value": 18})
        self.assertEqual(comparison["action"], {"type": "decision", "value": "approve"})

        aggregate = parse_rule_description("maximum date of LeavePeriod.StartDate", ["LeavePeriod[*].StartDate"])
        self.assertEqual(aggregate["action"], {
            "type": "aggregate", "operation": "max", "field": "LeavePeriod[*].StartDate",
        })
        self.assertIsNone(parse_rule_description("age is greater than 18", ["person.age", "claim.age"]))


class PythonInputParserTest(unittest.TestCase):
    def test_normalizes_nested_json_and_repeated_xml_records(self):
        with tempfile.TemporaryDirectory() as directory:
            json_path = Path(directory) / "rows.json"
            json_path.write_text('[{"person":{"name":"A"}},{"person":{"name":"B"}}]', encoding="utf-8")
            parsed_json = read_input_file(json_path)
            self.assertEqual(parsed_json["fields"], [{"name": "person.name", "isArray": False}])
            self.assertEqual(parsed_json["records"][1]["person.name"], "B")

            xml_path = Path(directory) / "employees.xml"
            xml_path.write_text(
                "<Root><Employees><Employee><Name>A</Name></Employee>"
                "<Employee><Name>B</Name></Employee></Employees></Root>",
                encoding="utf-8",
            )
            parsed_xml = read_input_file(xml_path)
            self.assertEqual(parsed_xml["records"], [{"Name": "A"}, {"Name": "B"}])
            self.assertEqual(parsed_xml["outputRootPathBase"], "Root.Employees.Employee")

    def test_reads_parquet_records_for_server_side_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "lookup.parquet"
            parquet.write_table(pa.Table.from_pylist([{"id": 1, "value": "one"}]), path)
            parsed = read_input_file(path)
            self.assertEqual(parsed["format"], "columnar")
            self.assertEqual(parsed["records"], [{"id": 1, "value": "one"}])


if __name__ == "__main__":
    unittest.main()
