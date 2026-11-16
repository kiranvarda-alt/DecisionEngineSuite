import unittest
from unittest.mock import Mock, patch

from server_python.common import ApiError
from server_python.output_adapters import _upload_s3, validate_credentials, validate_settings


class OutputAdapterTests(unittest.TestCase):
    def test_s3_delivery_uses_per_run_credentials_and_requested_object_location(self):
        client = Mock()
        settings = {"bucket": "decision-test-bucket", "region": "us-east-1", "prefix": "processed"}
        credentials = {
            "accessKeyId": "AKIATEST",
            "secretAccessKey": "secret test",
            "sessionToken": "token",
        }
        with patch("boto3.client", return_value=client) as create_client:
            location = _upload_s3(settings, credentials, "result.json", b"{}", "application/json")

        self.assertEqual(location, "s3://decision-test-bucket/processed/result.json")
        create_client.assert_called_once_with(
            "s3",
            region_name="us-east-1",
            aws_access_key_id="AKIATEST",
            aws_secret_access_key="secret test",
            aws_session_token="token",
        )
        client.put_object.assert_called_once_with(
            Bucket="decision-test-bucket", Key="processed/result.json",
            Body=b"{}", ContentType="application/json",
        )
        client.close.assert_called_once()

    def test_sftp_requires_a_pinned_host_key_and_accepts_per_run_private_key(self):
        with self.assertRaisesRegex(ApiError, "SFTP host-key fingerprint"):
            validate_settings({
                "destination": "sftp",
                "settings": {"host": "sftp.example.com", "port": 22, "username": "runner"},
            })

        destination, settings = validate_settings({
            "destination": "sftp",
            "settings": {
                "host": "sftp.example.com",
                "port": 22,
                "username": "runner",
                "remoteDirectory": "/uploads",
                "authType": "private_key",
                "hostKeyFingerprint": f"SHA256:{'A' * 43}",
            },
        })
        credentials = validate_credentials(destination, settings, {
            "privateKey": "-----BEGIN OPENSSH PRIVATE KEY-----\nkey\n-----END OPENSSH PRIVATE KEY-----",
            "passphrase": " phrase ",
        })
        self.assertEqual(settings["authType"], "private_key")
        self.assertEqual(credentials["passphrase"], " phrase ")
