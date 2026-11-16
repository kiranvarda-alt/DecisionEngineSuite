import base64
import hashlib
import hmac
import io
import json
import os
import posixpath
import re
import socket
import ssl
from contextlib import closing
from ftplib import Error as FTPError
from ftplib import FTP_TLS
from pathlib import PurePosixPath

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool

from .common import ApiError, ROOT, connect, error, read_json, timestamp
from .file_storage import resolve_output_directory, write_file_atomically


router = APIRouter()
MAX_OUTPUT_BYTES = 6_000_000
CONTENT_TYPES = {
    "application/json",
    "text/csv",
    "application/xml",
    "application/vnd.apache.arrow.file",
}


def _application_exists(application_id):
    with closing(connect()) as connection:
        return connection.execute("SELECT 1 FROM applications WHERE id = ?", (application_id,)).fetchone() is not None


def _text(value, label, *, required=True, maximum=1024):
    if not isinstance(value, str):
        raise ApiError(f"Provide a valid {label}.")
    value = value.strip()
    if (required and not value) or len(value) > maximum or any(ord(char) < 32 for char in value):
        raise ApiError(f"Provide a valid {label}.")
    return value


def _secret(value, label, *, required=True, maximum=4096):
    if not isinstance(value, str) or (required and not value) or len(value) > maximum or "\0" in value:
        raise ApiError(f"Provide a valid {label}.")
    return value


def _remote_path(value, label, *, required=False):
    value = _text(value, label, required=required)
    if "\\" in value or any(part == ".." for part in value.split("/")):
        raise ApiError(f"Provide a valid {label} without parent-directory segments.")
    return value


def _port(value):
    if isinstance(value, bool) or isinstance(value, float) and not value.is_integer():
        raise ApiError("Provide a valid destination port.")
    if isinstance(value, str) and not re.fullmatch(r"\d+", value):
        raise ApiError("Provide a valid destination port.")
    try:
        port = int(value)
    except (ValueError, TypeError, OverflowError):
        raise ApiError("Provide a valid destination port.") from None
    if not 1 <= port <= 65535:
        raise ApiError("Provide a valid destination port.")
    return port


def validate_settings(body):
    if not isinstance(body, dict) or body.get("destination") not in ("directory", "ftp", "sftp", "s3"):
        raise ApiError("Choose Directory, FTP, SFTP, or AWS S3.")
    destination = body["destination"]
    settings = body.get("settings")
    if not isinstance(settings, dict):
        raise ApiError("Destination settings are required.")

    if destination == "directory":
        path = _remote_path(settings.get("path", ""), "relative directory")
        if path.startswith("/") or re.match(r"^[A-Za-z]:", path):
            raise ApiError("Use a relative directory under the configured output directory.")
        return destination, {"path": path}

    if destination in ("ftp", "sftp"):
        host = _text(settings.get("host"), "host", maximum=255)
        if any(char.isspace() for char in host) or "://" in host or "/" in host or "@" in host:
            raise ApiError("Enter a host name or IP address without a URL, path, or user information.")
        result = {
            "host": host,
            "port": _port(settings.get("port", 21 if destination == "ftp" else 22)),
            "username": _text(settings.get("username"), "user name", maximum=255),
            "remoteDirectory": _remote_path(settings.get("remoteDirectory", ""), "remote directory"),
        }
        if destination == "sftp":
            auth_type = settings.get("authType", "password")
            if auth_type not in ("password", "private_key"):
                raise ApiError("Choose password or private-key SFTP authentication.")
            fingerprint = _text(settings.get("hostKeyFingerprint"), "SFTP host-key fingerprint", maximum=100)
            if not re.fullmatch(r"SHA256:[A-Za-z0-9+/]{43}", fingerprint):
                raise ApiError("Enter the server's SHA256 host-key fingerprint.")
            result["authType"] = auth_type
            result["hostKeyFingerprint"] = fingerprint
        return destination, result

    bucket = _text(settings.get("bucket"), "S3 bucket", maximum=63)
    if not re.fullmatch(r"(?=.{3,63}$)(?!\d{1,3}(?:\.\d{1,3}){3}$)(?!.*\.\.)(?!.*\.-)(?!.*-\.)[a-z0-9][a-z0-9.-]*[a-z0-9]", bucket):
        raise ApiError("Enter a valid AWS S3 bucket name.")
    region = _text(settings.get("region"), "AWS region", maximum=64)
    if not re.fullmatch(r"[a-z0-9-]{3,64}", region):
        raise ApiError("Enter a valid AWS region.")
    prefix = _remote_path(settings.get("prefix", ""), "S3 key prefix")
    if prefix.startswith("/"):
        raise ApiError("S3 key prefix must be relative.")
    return "s3", {"bucket": bucket, "region": region, "prefix": prefix.strip("/")}


def validate_credentials(destination, settings, credentials):
    if not isinstance(credentials, dict):
        raise ApiError("Provide credentials for this output run.")
    if destination == "ftp" or destination == "sftp" and settings["authType"] == "password":
        password = _secret(credentials.get("password"), "password", maximum=2048)
        return {"password": password}
    if destination == "sftp":
        private_key = _secret(credentials.get("privateKey"), "private key", maximum=16384)
        passphrase = _secret(credentials.get("passphrase", ""), "private-key passphrase", required=False, maximum=2048)
        if "PRIVATE KEY-----" not in private_key:
            raise ApiError("Provide a valid OpenSSH or PEM private key.")
        return {"privateKey": private_key, "passphrase": passphrase}
    if destination == "s3":
        access_key_id = _secret(credentials.get("accessKeyId"), "AWS access key ID", maximum=128)
        secret_access_key = _secret(credentials.get("secretAccessKey"), "AWS secret access key", maximum=256)
        session_token = _secret(credentials.get("sessionToken", ""), "AWS session token", required=False, maximum=4096)
        return {
            "accessKeyId": access_key_id,
            "secretAccessKey": secret_access_key,
            "sessionToken": session_token,
        }
    if credentials:
        raise ApiError("Directory output does not use remote credentials.")
    return {}


def _validate_file(file_name, content_type, encoded_content):
    file_name = _text(file_name, "output file name", maximum=255)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", file_name) or file_name in (".", ".."):
        raise ApiError("Output file names may contain only letters, numbers, dots, underscores, and hyphens.")
    content_type = _text(content_type, "output content type", maximum=100).split(";", 1)[0].strip().lower()
    if content_type not in CONTENT_TYPES:
        raise ApiError("Choose a supported output file format.")
    if not isinstance(encoded_content, str):
        raise ApiError("Output file content is required.")
    try:
        content = base64.b64decode(encoded_content, validate=True)
    except (ValueError, base64.binascii.Error):
        raise ApiError("Output file content is invalid.") from None
    if not content or len(content) > MAX_OUTPUT_BYTES:
        raise ApiError("Output files must be between 1 byte and 6 MB.")
    return file_name, content_type, content


def _configured_settings(application_id):
    with closing(connect()) as connection:
        row = connection.execute(
            "SELECT destination, settings_json FROM application_output_adapters WHERE application_id = ?",
            (application_id,),
        ).fetchone()
    if row is None:
        raise ApiError("Save an output destination before generating a file.", 409)
    return row["destination"], json.loads(row["settings_json"])


def _directory_target(settings):
    configured_root = os.environ.get("OUTPUT_DIRECTORY", ROOT / "data" / "exports")
    return resolve_output_directory(
        configured_root,
        settings["path"],
        symlink_error="Output directories cannot contain symbolic links.",
        confinement_error="The output directory must remain under the configured server output directory.",
        unavailable_error="The configured server output directory is unavailable.",
    )


def _write_directory(settings, file_name, content):
    root, target = _directory_target(settings)
    write_file_atomically(
        target,
        file_name,
        content,
        unavailable_error="The output file could not be saved in the configured server directory.",
    )
    output_path = target / file_name
    return str(output_path.relative_to(root))


def _upload_ftp(settings, credentials, file_name, content):
    try:
        with FTP_TLS(timeout=15, context=ssl.create_default_context()) as client:
            client.connect(settings["host"], settings["port"])
            client.login(settings["username"], credentials["password"])
            client.prot_p()
            if settings["remoteDirectory"]:
                client.cwd(settings["remoteDirectory"])
            client.storbinary(f"STOR {file_name}", io.BytesIO(content))
    except (OSError, ssl.SSLError, EOFError, FTPError, ValueError) as exc:
        raise ApiError("FTPS upload failed. Check the server, TLS certificate, credentials, and remote directory.", 502) from exc
    return posixpath.join(settings["remoteDirectory"] or "/", file_name)


def _upload_sftp(settings, credentials, file_name, content):
    try:
        import paramiko
    except ImportError as exc:
        raise ApiError("SFTP support is unavailable; install the server dependencies.", 503) from exc

    transport = None
    client = None
    try:
        sock = socket.create_connection((settings["host"], settings["port"]), timeout=15)
        transport = paramiko.Transport(sock)
        transport.banner_timeout = 15
        transport.auth_timeout = 15
        transport.start_client(timeout=15)
        key = transport.get_remote_server_key()
        digest = base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode("ascii").rstrip("=")
        actual_fingerprint = f"SHA256:{digest}"
        if not hmac.compare_digest(actual_fingerprint, settings["hostKeyFingerprint"]):
            raise ApiError("The SFTP server host-key fingerprint does not match the saved value.", 502)
        if settings["authType"] == "password":
            transport.auth_password(settings["username"], credentials["password"])
        else:
            private_key = None
            for key_type in (paramiko.Ed25519Key, paramiko.ECDSAKey, paramiko.RSAKey):
                try:
                    private_key = key_type.from_private_key(
                        io.StringIO(credentials["privateKey"]),
                        password=credentials["passphrase"] or None,
                    )
                    break
                except (paramiko.SSHException, ValueError):
                    continue
            if private_key is None:
                raise ApiError("The SFTP private key is invalid or could not be decrypted.")
            transport.auth_publickey(settings["username"], private_key)
        client = paramiko.SFTPClient.from_transport(transport)
        remote_directory = settings["remoteDirectory"] or "."
        _ensure_sftp_directory(client, remote_directory)
        remote_path = posixpath.join(remote_directory, file_name)
        with client.file(remote_path, "wb") as remote_file:
            remote_file.write(content)
    except ApiError:
        raise
    except (OSError, paramiko.SSHException, EOFError, ValueError) as exc:
        raise ApiError("SFTP upload failed. Check the server, host-key fingerprint, credentials, and remote directory.", 502) from exc
    finally:
        if client is not None:
            client.close()
        if transport is not None:
            transport.close()
    return posixpath.join(settings["remoteDirectory"] or "/", file_name)


def _ensure_sftp_directory(client, directory):
    current = "/" if directory.startswith("/") else "."
    for segment in PurePosixPath(directory).parts:
        if segment in ("/", "."):
            continue
        current = posixpath.join(current, segment)
        try:
            client.stat(current)
        except OSError:
            client.mkdir(current)


def _upload_s3(settings, credentials, file_name, content, content_type):
    try:
        import boto3
        from botocore.exceptions import BotoCoreError, ClientError
    except ImportError as exc:
        raise ApiError("AWS S3 support is unavailable; install the server dependencies.", 503) from exc

    key = posixpath.join(settings["prefix"], file_name) if settings["prefix"] else file_name
    try:
        client = boto3.client(
            "s3",
            region_name=settings["region"],
            aws_access_key_id=credentials["accessKeyId"],
            aws_secret_access_key=credentials["secretAccessKey"],
            aws_session_token=credentials["sessionToken"] or None,
        )
        client.put_object(Bucket=settings["bucket"], Key=key, Body=content, ContentType=content_type)
    except (BotoCoreError, ClientError, ValueError) as exc:
        raise ApiError("AWS S3 upload failed. Check the bucket, region, credentials, and permissions.", 502) from exc
    finally:
        if "client" in locals():
            client.close()
    return f"s3://{settings['bucket']}/{key}"


def deliver_output(application_id, file_name, content_type, content, credentials):
    destination, settings = _configured_settings(application_id)
    credentials = validate_credentials(destination, settings, credentials)
    if destination == "directory":
        location = _write_directory(settings, file_name, content)
    elif destination == "ftp":
        location = _upload_ftp(settings, credentials, file_name, content)
    elif destination == "sftp":
        location = _upload_sftp(settings, credentials, file_name, content)
    else:
        location = _upload_s3(settings, credentials, file_name, content, content_type)
    return {"destination": destination, "fileName": file_name, "location": location}


@router.get("/api/applications/{application_id}/output-adapter")
def get_output_adapter(application_id: int):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    with closing(connect()) as connection:
        row = connection.execute(
            "SELECT destination, settings_json, updated_at FROM application_output_adapters WHERE application_id = ?",
            (application_id,),
        ).fetchone()
    if row is None:
        return {"destination": "", "settings": {}, "updatedAt": None}
    return {
        "destination": row["destination"],
        "settings": json.loads(row["settings_json"]),
        "updatedAt": row["updated_at"],
    }


@router.put("/api/applications/{application_id}/output-adapter")
async def save_output_adapter(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    if isinstance(body, dict) and "credentials" in body:
        raise ApiError("Remote credentials are requested for each upload and cannot be saved.")
    destination, settings = validate_settings(body)
    now = timestamp()
    with closing(connect()) as connection, connection:
        connection.execute(
            """INSERT INTO application_output_adapters (application_id, destination, settings_json, updated_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(application_id) DO UPDATE SET destination = excluded.destination,
                 settings_json = excluded.settings_json, updated_at = excluded.updated_at""",
            (application_id, destination, json.dumps(settings), now),
        )
    return {"destination": destination, "settings": settings, "updatedAt": now}


@router.delete("/api/applications/{application_id}/output-adapter")
def delete_output_adapter(application_id: int):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    with closing(connect()) as connection, connection:
        result = connection.execute(
            "DELETE FROM application_output_adapters WHERE application_id = ?", (application_id,)
        )
    return {"deleted": result.rowcount}


@router.post("/api/applications/{application_id}/output-adapter/deliver")
async def send_output(application_id: int, request: Request):
    if not _application_exists(application_id):
        return error(404, "Application not found.")
    body, response = await read_json(request)
    if response is not None:
        return response
    if not isinstance(body, dict):
        raise ApiError("Output request must be an object.")
    file_name, content_type, content = _validate_file(
        body.get("fileName"), body.get("contentType"), body.get("contentBase64")
    )
    result = await run_in_threadpool(
        deliver_output, application_id, file_name, content_type, content, body.get("credentials", {})
    )
    return result
