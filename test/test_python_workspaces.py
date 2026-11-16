import json
import os
import socket
import subprocess
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


ROOT = Path(__file__).resolve().parent.parent


def unused_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def request(base, path, method="GET", body=None, raw=None):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = Request(base + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        response = urlopen(req, timeout=5)
    except HTTPError as exc:
        response = exc
    with response:
        return response.status, json.load(response)


class WorkspaceMigrationTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.python_port, self.web_port = (unused_port() for _ in range(2))
        self.env = {
            **os.environ,
            "DATABASE_PATH": str(Path(self.directory.name) / "applications.sqlite"),
            "API_PORT": str(self.python_port),
        }
        self.logs = tempfile.TemporaryFile(mode="w+")
        self.addCleanup(self.logs.close)
        self.python = self.start(
            [str(ROOT / ".venv/bin/python"), "-m", "server_python"], self.python_port, "/api/health"
        )
        self.web = self.start(
            [str(ROOT / "node_modules/.bin/vite"), "--host", "127.0.0.1", "--port", str(self.web_port),
             "--strictPort"],
            self.web_port, "/api/health",
        )
        self.python_base = f"http://127.0.0.1:{self.python_port}"
        self.web_base = f"http://127.0.0.1:{self.web_port}"

    def start(self, command, port, health_path):
        process = subprocess.Popen(command, cwd=ROOT, env=self.env, stdout=self.logs, stderr=subprocess.STDOUT)
        self.addCleanup(self.stop, process)
        for _ in range(200):
            if process.poll() is not None:
                break
            try:
                if request(f"http://127.0.0.1:{port}", health_path)[0] == 200:
                    return process
            except (URLError, TimeoutError):
                time.sleep(0.05)
        self.logs.seek(0)
        self.fail(f"Server failed to start: {command}\n{self.logs.read()}")

    @staticmethod
    def stop(process):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=10)

    def test_workspace_api_shares_data_with_python_and_vite(self):
        status, initial = request(self.web_base, "/api/workspaces?check=proxy")
        self.assertEqual(status, 200)
        self.assertEqual(initial[0]["name"], "Northstar Studio")
        status, created = request(self.web_base, "/api/workspaces", "POST", {"name": "  Python workspace  "})
        self.assertEqual(status, 201)
        self.assertEqual(created["name"], "Python workspace")
        self.assertEqual(request(self.python_base, "/api/workspaces")[1][-1], created)

        status, application = request(self.web_base, "/api/applications", "POST", {
            "name": "Shared application", "category": "Test", "workspaceId": created["id"],
        })
        self.assertEqual(status, 201)
        self.assertEqual(application["workspaceId"], created["id"])
        self.assertEqual(request(self.web_base, f"/api/applications?workspaceId={created['id']}")[1][0]["id"], application["id"])

        path = f"/api/workspaces/{created['id']}"
        status, renamed = request(self.web_base, path, "PATCH", {"name": " Renamed "})
        self.assertEqual(status, 200)
        self.assertEqual(renamed["name"], "Renamed")
        self.assertEqual(renamed["createdAt"], created["createdAt"])
        self.assertEqual(request(self.python_base, "/api/workspaces")[1][-1], renamed)
        self.assertEqual(request(self.python_base, "/api/workspaces")[1][-1], renamed)

    def test_validation_and_conflicts(self):
        path = "/api/workspaces"
        self.assertEqual(request(self.python_base, path, "POST", {"name": "Northstar Studio"})[0], 409)
        self.assertEqual(request(self.python_base, path, "POST", {"name": " "})[0], 400)
        self.assertEqual(request(self.python_base, path, "POST", {"name": "😀" * 51})[0], 400)
        self.assertEqual(request(self.python_base, path, "POST", raw=b"{")[1]["error"], "Request body must be valid JSON.")
        self.assertEqual(request(self.python_base, f"{path}/999999", "PATCH", {"name": "Missing"})[0], 404)
        _, created = request(self.python_base, path, "POST", {"name": "Second"})
        self.assertEqual(request(self.python_base, f"{path}/{created['id']}", "PATCH", {"name": "Northstar Studio"})[0], 409)

    def test_simultaneous_python_api_writes(self):
        def create(index):
            base = self.python_base if index % 2 else self.web_base
            return request(base, "/api/workspaces", "POST", {"name": f"Concurrent {index}"})

        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(create, range(40)))
        self.assertTrue(all(status == 201 for status, _ in results), results)
        names = {workspace["name"] for workspace in request(self.web_base, "/api/workspaces")[1]}
        self.assertTrue({f"Concurrent {index}" for index in range(40)} <= names)

    def test_application_api_preserves_contract_and_imports_rules(self):
        path = "/api/applications"
        status, created = request(self.web_base, path, "POST", {
            "name": "  Python app  ", "category": "  Science  ",
            "metadata": {"members": 3, "custom": "kept"},
        })
        self.assertEqual(status, 201)
        self.assertEqual(created["name"], "Python app")
        self.assertEqual(created["category"], "Science")
        self.assertEqual(created["status"], "Active")
        self.assertEqual(created["icon"], "PY")
        self.assertEqual(created["metadata"]["custom"], "kept")
        self.assertEqual(request(self.python_base, f"{path}?workspaceId={created['workspaceId']}")[1][-1], created)
        self.assertEqual(request(self.python_base, f"{path}?workspaceId={created['workspaceId']}")[1][-1], created)

        status, updated = request(self.web_base, f"{path}/{created['id']}", "PATCH", {
            "name": "Renamed", "status": "Pending", "metadata": {"members": 8},
        })
        self.assertEqual(status, 200)
        self.assertEqual(updated["icon"], "RE")
        self.assertEqual(updated["metadata"]["custom"], "kept")
        self.assertEqual(updated["metadata"]["members"], 8)
        self.assertEqual(updated["status"], "Pending")
        self.assertEqual(request(self.python_base, f"{path}?workspaceId={created['workspaceId']}")[1][-1], updated)
        self.assertEqual(request(self.web_base, f"{path}/{created['id']}/letters")[0:2], (200, []))
        self.assertEqual(request(self.web_base, path, "POST", {"name": "Renamed", "category": "Test"})[0], 409)
        self.assertEqual(request(self.web_base, path, "POST", {"name": "Invalid", "category": "Test", "workspaceId": 999999})[0], 400)
        self.assertEqual(request(self.web_base, f"{path}/{created['id']}", "PATCH", {"category": ""})[0], 400)
        self.assertEqual(request(self.web_base, f"{path}/999999", "PATCH", {"name": "Missing"})[0], 404)

    def test_default_workspace_still_works_after_rename(self):
        _, workspaces = request(self.web_base, "/api/workspaces")
        default_id = workspaces[0]["id"]
        self.assertEqual(request(self.web_base, f"/api/workspaces/{default_id}", "PATCH", {"name": "Renamed default"})[0], 200)
        status, application = request(self.web_base, "/api/applications", "POST", {"name": "Default app", "category": "Test"})
        self.assertEqual(status, 201)
        self.assertEqual(application["workspaceId"], default_id)

    def test_read_only_rules_match_node_with_approved_version_and_draft(self):
        rules_path = "/api/applications/1/rules"
        rule = {
            "variableName": "result", "outputRootPath": "", "priority": 7,
            "ruleName": "Approved", "description": "First version",
            "ruleJson": {"condition": {}, "action": {}},
            "approvalStatus": "approved", "active": True,
        }
        status, created = request(self.web_base, rules_path, "POST", rule)
        self.assertEqual(status, 201)
        rule_id = created["id"]
        status, draft = request(self.web_base, f"/api/rules/{rule_id}", "PUT", {
            **rule, "ruleName": "Draft", "priority": 2, "approvalStatus": "draft",
            "expectedVersion": created["version"], "expectedApprovedVersion": created["approvedVersion"],
            "expectedActive": created["active"],
        })
        self.assertEqual(status, 200)
        self.assertEqual(draft["approvalStatus"], "draft")

        for path in ("/api/applications/1/active-rules", f"/api/rules/{rule_id}/versions"):
            python_result = request(self.python_base, path)
            self.assertEqual(request(self.web_base, path), python_result)
        self.assertEqual(request(self.web_base, "/api/applications/1/active-rules")[1][0]["ruleName"], "Approved")
        self.assertEqual(request(self.web_base, f"/api/rules/{rule_id}/versions")[1][0]["ruleName"], "Draft")
        package_path = "/api/applications/1/rule-package?formatVersion=2&approval=draft&state=active"
        self.assertEqual(request(self.web_base, package_path), request(self.python_base, package_path))
        package = request(self.web_base, package_path)[1]
        self.assertEqual(len(package["rules"]), 1)
        imported = request(self.web_base, "/api/import-application", "POST", {
            "workspaceId": 1, "application": {**package["application"], "name": "Hybrid import"},
            "package": package,
        })
        self.assertEqual(imported[0], 201)
        self.assertEqual(imported[1]["application"]["name"], "Hybrid import")
        self.assertTrue(imported[1]["rules"][0]["active"])
        self.assertTrue(any(item["name"] == "Hybrid import" for item in request(self.web_base, "/api/applications?workspaceId=1")[1]))
        self.assertEqual(request(self.web_base, "/api/applications/999999/active-rules")[0], 404)
        self.assertEqual(request(self.web_base, "/api/rules/999999/versions")[0], 404)

    def test_ai_execution_requires_redacted_xml_and_rules_from_the_application(self):
        _, target = request(self.web_base, "/api/applications", "POST", {
            "name": "Scenario target", "category": "Test",
        })
        _, other = request(self.web_base, "/api/applications", "POST", {
            "name": "Scenario source", "category": "Test",
        })
        status, rule = request(self.web_base, f"/api/applications/{other['id']}/rules", "POST", {
            "variableName": "decision", "outputRootPath": "", "priority": 1,
            "ruleName": "Check age", "letterCode": "", "description": "Check age",
            "ruleJson": {"condition": {}, "action": {}},
        })
        self.assertEqual(status, 201)
        path = f"/api/applications/{target['id']}/execution-scenarios"
        body = {
            "ruleIds": [rule["id"]], "scenariosPerRule": 1,
            "xmlTemplate": "<Case><Age></Age></Case>",
        }
        status, result = request(self.web_base, path, "POST", body)
        self.assertEqual(status, 400)
        self.assertIn("unavailable in this application", result["error"])

        body["xmlTemplate"] = "<Case><Age>private sample value</Age></Case>"
        status, result = request(self.web_base, path, "POST", body)
        self.assertEqual(status, 400)
        self.assertIn("value-redacted", result["error"])

        body["xmlTemplate"] = "<Case><Age></Age></Case>"
        body["scenariosPerRule"] = True
        self.assertEqual(request(self.web_base, path, "POST", body)[0], 400)

    def test_vite_routes_all_api_paths_to_python(self):
        self.stop(self.python)
        for path in ("/api/workspaces", "/api/applications", "/api/applications/1/active-rules", "/api/rules/1/versions"):
            with self.subTest(path=path), self.assertRaises(HTTPError) as response:
                urlopen(self.web_base + path, timeout=5)
            self.assertIn(response.exception.code, (500, 502, 503))
            response.exception.close()
        with self.assertRaises(HTTPError) as response:
            urlopen(self.web_base + "/api/applications/1/letters", timeout=5)
        self.assertIn(response.exception.code, (500, 502, 503))
        response.exception.close()


if __name__ == "__main__":
    unittest.main()
