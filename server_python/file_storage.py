import os
import tempfile
from pathlib import Path

from .common import ApiError


def resolve_output_directory(
    configured_root, relative_path, *, symlink_error, confinement_error, unavailable_error,
):
    root = Path(configured_root).expanduser()
    try:
        root.mkdir(parents=True, exist_ok=True)
        root = root.resolve(strict=True)
        target = root
        for segment in relative_path.split("/") if relative_path else ():
            target = target / segment
            if target.is_symlink():
                raise ApiError(symlink_error)
            target.mkdir(exist_ok=True)
        target = target.resolve(strict=True)
    except ApiError:
        raise
    except OSError as exc:
        raise ApiError(unavailable_error, 503) from exc
    if target != root and root not in target.parents:
        raise ApiError(confinement_error)
    return root, target


def write_file_atomically(target, file_name, content, *, unavailable_error):
    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(dir=target, prefix=".output-", delete=False) as output:
            temporary_path = Path(output.name)
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary_path, target / file_name)
    except OSError as exc:
        raise ApiError(unavailable_error, 503) from exc
    finally:
        if temporary_path is not None and temporary_path.exists():
            temporary_path.unlink()
