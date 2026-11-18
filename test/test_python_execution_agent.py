import json
import unittest

from server_python.common import ApiError
from server_python.copilot import parse_execution_scenarios, validate_redacted_xml_template


class ExecutionAgentValidationTest(unittest.TestCase):
    def setUp(self):
        self.template = "<Case><Age></Age><Region></Region></Case>"
        self.rules = [{"id": 8}, {"id": 12}]

    def test_accepts_all_requested_scenarios_with_the_same_xml_structure(self):
        scenarios = [
            {"ruleId": rule_id, "scenarioNumber": number, "name": f"Case {rule_id}-{number}",
             "objective": "Exercise a rule", "xml": f"<Case><Age>{number}</Age><Region>NW</Region></Case>"}
            for rule_id in (8, 12)
            for number in (1, 2)
        ]
        result = parse_execution_scenarios(
            json.dumps({"scenarios": scenarios}), self.rules, 2, self.template,
        )
        self.assertEqual(len(result), 4)

    def test_rejects_unredacted_templates_and_generated_structure_changes(self):
        with self.assertRaisesRegex(ApiError, "values must be redacted|value-redacted"):
            validate_redacted_xml_template("<Case><Name>Alice</Name></Case>")

        scenario = {
            "ruleId": 8, "scenarioNumber": 1, "name": "Changed structure",
            "objective": "Exercise the rule", "xml": "<Case><Age>21</Age></Case>",
        }
        with self.assertRaisesRegex(ApiError, "changed the XML structure"):
            parse_execution_scenarios(
                json.dumps({"scenarios": [scenario]}), self.rules[:1], 1, self.template,
            )

    def test_accepts_different_repeated_record_counts(self):
        template = "<Root><Cases><Case><Age></Age></Case></Cases></Root>"
        scenario = {
            "ruleId": 8, "scenarioNumber": 1, "name": "Repeated records",
            "objective": "Exercise the rule",
            "xml": "<Root><Cases><Case><Age>17</Age></Case><Case><Age>21</Age></Case></Cases></Root>",
        }
        result = parse_execution_scenarios(
            json.dumps({"scenarios": [scenario]}), self.rules[:1], 1, template,
        )
        self.assertEqual(len(result), 1)

    def test_rejects_entities_in_xml_templates(self):
        with self.assertRaisesRegex(ApiError, "entities are not supported"):
            validate_redacted_xml_template(
                '<!DOCTYPE Case [<!ENTITY x "value">]><Case><Age>&x;</Age></Case>'
            )


if __name__ == "__main__":
    unittest.main()
